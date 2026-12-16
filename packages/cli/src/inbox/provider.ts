/**
 * @module @devpad/cli/inbox/provider
 *
 * devpad-inbox (task 3.2, AD-15) — the `MachineProvider` the daemon loop
 * takes as a parameter: tmux session-option marking, notifications
 * (`terminal-notifier` when present, else `osascript`), a directory probe,
 * clock and sleep. Every tmux/notify call is best-effort — a machine with
 * no tmux server (or neither notifier) still runs the daemon cleanly.
 */

import { apple_string } from "./quoting.js";
import type { FsLike, Runner } from "./runtime.js";

export type TmuxProvider = {
	/** True only when the session is LIVE — `tmux has-session` exit 0. */
	has_session: (session: string) => boolean;
	set_option: (session: string, name: string, value: string) => boolean;
};

/** Failure of any kind (no binary, no server) reads as "not live". */
export const tmux_provider = (run: Runner): TmuxProvider => ({
	has_session: (session) => run(["tmux", "has-session", "-t", session]).exitCode === 0,
	set_option: (session, name, value) => run(["tmux", "set-option", "-t", session, name, value]).exitCode === 0,
});

export type Notifier = { notify: (title: string, body: string) => void };

/**
 * `terminal-notifier` when on PATH, else `osascript display notification`.
 * When neither exists, notifications are silently dropped.
 */
export const notifier = (run: Runner): Notifier => {
	const use_terminal_notifier = run(["which", "terminal-notifier"]).exitCode === 0;
	return {
		notify: (title, body) => {
			if (use_terminal_notifier) {
				run(["terminal-notifier", "-title", title, "-message", body]);
				return;
			}
			run(["osascript", "-e", `display notification ${apple_string(body)} with title ${apple_string(title)}`]);
		},
	};
};

export type MachineProvider = {
	tmux: TmuxProvider;
	/** One notification per call — the provider decides the transport. */
	notify: (title: string, body: string) => void;
	is_dir: (path: string) => boolean;
	now_ms: () => number;
	sleep: (ms: number) => Promise<void>;
};

export const machine_provider = (run: Runner, fs: FsLike): MachineProvider => ({
	tmux: tmux_provider(run),
	notify: notifier(run).notify,
	is_dir: (path) => fs.is_dir(path),
	now_ms: () => Date.now(),
	sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
});

/** Test stand-in: records notifications and option writes. */
export const memory_provider = (
	options: {
		live_sessions?: string[];
		existing_dirs?: string[];
		now?: number;
	} = {},
): MachineProvider & {
	notifications: Array<{ title: string; body: string }>;
	options: Array<{ session: string; name: string; value: string }>;
	set_now: (ms: number) => void;
} => {
	const live = new Set(options.live_sessions ?? []);
	const dirs = new Set(options.existing_dirs ?? []);
	const notifications: Array<{ title: string; body: string }> = [];
	const options_writes: Array<{ session: string; name: string; value: string }> = [];
	let now = options.now ?? 0;
	return {
		notifications,
		options: options_writes,
		tmux: {
			has_session: (session) => live.has(session),
			set_option: (session, name, value) => {
				options_writes.push({ session, name, value });
				return true;
			},
		},
		notify: (title, body) => {
			notifications.push({ title, body });
		},
		is_dir: (path) => dirs.has(path),
		now_ms: () => now,
		sleep: async () => undefined,
		set_now: (ms) => {
			now = ms;
		},
	};
};
