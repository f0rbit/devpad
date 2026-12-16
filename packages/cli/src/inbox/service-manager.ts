/**
 * @module @devpad/cli/inbox/service-manager
 *
 * devpad-inbox (task 3.2, AD-15) — the `ServiceManager` seam: writing and
 * loading launchd plists for the daemon (KeepAlive) and the weekday 09:00
 * digest. The launchd implementation takes an injectable `Runner` and
 * `FsLike`, so tests never touch the real launchd; the in-memory manager
 * records every call.
 *
 * KeepAlive is `{ SuccessfulExit: false }` on the daemon: launchd restarts
 * it on CRASHES but honours a clean exit — which is exactly how a 401
 * ("run devpad login") stops the daemon without a launchd hot-loop.
 */

import { err, ok, type Result } from "@f0rbit/corpus";
import type { FsLike, Runner } from "./runtime.js";

export type LaunchdCalendarInterval = { hour: number; minute: number; weekday: number };

export type LaunchdPlist = {
	label: string;
	program_arguments: string[];
	run_at_load: boolean;
	keep_alive: boolean | { successful_exit: boolean };
	start_calendar_interval?: LaunchdCalendarInterval[];
	/** launchd starts jobs with no shell environment — PATH must be explicit for tmux/terminal-notifier. */
	environment?: Record<string, string>;
};

/* ─── well-known services (generic labels — devpad.tools reverse-DNS) ─── */

export const DAEMON_LABEL = "tools.devpad.inbox.daemon";
export const DIGEST_LABEL = "tools.devpad.inbox.digest";

export const daemon_plist = (program_arguments: string[]): LaunchdPlist => ({
	label: DAEMON_LABEL,
	program_arguments,
	run_at_load: true,
	keep_alive: { successful_exit: false },
});

/** Monday–Friday 09:00 — launchd `Weekday` 1 = Monday. */
export const WEEKDAY_DIGEST_HOURS = 9;
export const WEEKDAY_DIGEST_MINUTES = 0;
export const DIGEST_WEEKDAYS = [1, 2, 3, 4, 5] as const;

export const digest_plist = (program_arguments: string[]): LaunchdPlist => ({
	label: DIGEST_LABEL,
	program_arguments,
	run_at_load: false,
	keep_alive: false,
	start_calendar_interval: DIGEST_WEEKDAYS.map((weekday) => ({
		weekday,
		hour: WEEKDAY_DIGEST_HOURS,
		minute: WEEKDAY_DIGEST_MINUTES,
	})),
});

/* ─── plist XML (deterministic, unit-tested) ──────────────────────── */

const xml_escape = (value: string): string =>
	value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

export const plist_xml = (plist: LaunchdPlist): string => {
	const lines: string[] = [
		`<?xml version="1.0" encoding="UTF-8"?>`,
		`<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
		`<plist version="1.0">`,
		`<dict>`,
		`\t<key>Label</key>`,
		`\t<string>${xml_escape(plist.label)}</string>`,
		`\t<key>ProgramArguments</key>`,
		`\t<array>`,
	];
	for (const argument of plist.program_arguments) lines.push(`\t\t<string>${xml_escape(argument)}</string>`);
	lines.push(`\t</array>`);
	if (plist.environment !== undefined && Object.keys(plist.environment).length > 0) {
		lines.push(`\t<key>EnvironmentVariables</key>`);
		lines.push(`\t<dict>`);
		for (const [name, value] of Object.entries(plist.environment)) {
			lines.push(`\t\t<key>${xml_escape(name)}</key>`);
			lines.push(`\t\t<string>${xml_escape(value)}</string>`);
		}
		lines.push(`\t</dict>`);
	}
	lines.push(`\t<key>RunAtLoad</key>`);
	lines.push(plist.run_at_load ? `\t<true/>` : `\t<false/>`);
	lines.push(`\t<key>KeepAlive</key>`);
	if (typeof plist.keep_alive === "boolean") {
		lines.push(plist.keep_alive ? `\t<true/>` : `\t<false/>`);
	} else {
		lines.push(`\t<dict>`);
		lines.push(`\t\t<key>SuccessfulExit</key>`);
		lines.push(plist.keep_alive.successful_exit ? `\t\t<true/>` : `\t\t<false/>`);
		lines.push(`\t</dict>`);
	}
	if (plist.start_calendar_interval !== undefined && plist.start_calendar_interval.length > 0) {
		lines.push(`\t<key>StartCalendarInterval</key>`);
		lines.push(`\t<array>`);
		for (const interval of plist.start_calendar_interval) {
			lines.push(`\t\t<dict>`);
			lines.push(`\t\t\t<key>Hour</key>`);
			lines.push(`\t\t\t<integer>${String(interval.hour)}</integer>`);
			lines.push(`\t\t\t<key>Minute</key>`);
			lines.push(`\t\t\t<integer>${String(interval.minute)}</integer>`);
			lines.push(`\t\t\t<key>Weekday</key>`);
			lines.push(`\t\t\t<integer>${String(interval.weekday)}</integer>`);
			lines.push(`\t\t</dict>`);
		}
		lines.push(`\t</array>`);
	}
	lines.push(`</dict>`);
	lines.push(`</plist>`);
	return `${lines.join("\n")}\n`;
};

/* ─── the seam ────────────────────────────────────────────────────── */

export type ServiceError = { kind: "launchctl" | "io"; message: string };
const service_error = (kind: ServiceError["kind"], message: string): ServiceError => ({ kind, message });

export type ServiceManager = {
	/** Write the plist and load it with launchd. */
	install: (plist: LaunchdPlist, plist_path: string) => Result<void, ServiceError>;
	/** Unload and delete the plist. Idempotent. */
	uninstall: (plist: LaunchdPlist, plist_path: string) => Result<void, ServiceError>;
	is_installed: (plist_path: string) => boolean;
	is_loaded: (label: string) => boolean;
};

const dirname_of = (path: string): string => {
	const index = path.lastIndexOf("/");
	return index <= 0 ? "/" : path.slice(0, index);
};

export const launchd_service_manager = (runner: Runner, fs: FsLike): ServiceManager => ({
	install: (plist, plist_path) => {
		const made = fs.mkdir_p(dirname_of(plist_path));
		if (!made.ok) return err(service_error("io", `cannot create ${dirname_of(plist_path)}: ${made.error.message}`));
		const written = fs.write_text(plist_path, plist_xml(plist));
		if (!written.ok) return err(service_error("io", `cannot write ${plist_path}: ${written.error.message}`));
		if (runner(["launchctl", "list", plist.label]).exitCode === 0) runner(["launchctl", "unload", plist_path]);
		const loaded = runner(["launchctl", "load", plist_path]);
		if (loaded.exitCode !== 0) {
			return err(service_error("launchctl", `launchctl load ${plist_path} failed: ${loaded.stderr.trim()}`));
		}
		return ok(undefined);
	},
	uninstall: (_plist, plist_path) => {
		runner(["launchctl", "unload", plist_path]);
		const removed = fs.remove(plist_path);
		if (!removed.ok) return err(service_error("io", `cannot remove ${plist_path}: ${removed.error.message}`));
		return ok(undefined);
	},
	is_installed: (plist_path) => fs.exists(plist_path),
	is_loaded: (label) => runner(["launchctl", "list", label]).exitCode === 0,
});

/** Test / programmatic stand-in: records install/uninstall calls. */
export const memory_service_manager = (
	initial: {
		installed?: Partial<Record<string, boolean>>;
		loaded?: Partial<Record<string, boolean>>;
	} = {},
): ServiceManager & {
	installed: Partial<Record<string, boolean>>;
	loaded: Partial<Record<string, boolean>>;
	installed_plists: Array<{ label: string; plist_path: string }>;
	uninstalled: Array<{ label: string; plist_path: string }>;
} => {
	const installed: Partial<Record<string, boolean>> = initial.installed ?? {};
	const loaded: Partial<Record<string, boolean>> = initial.loaded ?? {};
	const installed_plists: Array<{ label: string; plist_path: string }> = [];
	const uninstalled: Array<{ label: string; plist_path: string }> = [];
	return {
		installed,
		loaded,
		installed_plists,
		uninstalled,
		install: (plist, plist_path) => {
			installed[plist_path] = true;
			loaded[plist.label] = true;
			installed_plists.push({ label: plist.label, plist_path });
			return ok(undefined);
		},
		uninstall: (plist, plist_path) => {
			installed[plist_path] = false;
			loaded[plist.label] = false;
			uninstalled.push({ label: plist.label, plist_path });
			return ok(undefined);
		},
		is_installed: (plist_path) => installed[plist_path] === true,
		is_loaded: (label) => loaded[label] === true,
	};
};
