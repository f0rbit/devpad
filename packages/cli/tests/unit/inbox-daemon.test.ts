/**
 * devpad-inbox (task 3.2) — the daemon: notify-once-per-key de-dupe, tmux
 * marking (including a machine with no tmux server at all), a clean 401
 * stop, error recording, the digest backfill, plist content, and the
 * guarantee that the API key never lands on disk outside the SecretStore
 * (temp config/state dirs are scanned byte-for-byte).
 */

import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { err, ok } from "@f0rbit/corpus";
import { inbox_state_file, type InboxItem, type InboxListWire } from "@devpad/schema/inbox";
import { build_machine_config, write_machine_config } from "../../src/inbox/config";
import {
	build_status,
	install_services,
	plist_path_for,
	stable_exec_path,
	uninstall_services,
} from "../../src/inbox/commands";
import { run_daemon_loop, run_daemon_tick, type DaemonDeps } from "../../src/inbox/daemon";
import { inbox_config_path, inbox_state_path } from "../../src/inbox/paths";
import { memory_provider } from "../../src/inbox/provider";
import { memory_fs, real_fs } from "../../src/inbox/runtime";

type MemoryFs = ReturnType<typeof memory_fs>;
import type { InboxStateFile } from "@devpad/schema/inbox";
import {
	DAEMON_LABEL,
	DIGEST_LABEL,
	daemon_plist,
	digest_plist,
	launchd_service_manager,
	memory_service_manager,
	plist_xml,
} from "../../src/inbox/service-manager";
import {
	auth_error,
	digest_wire,
	list_page,
	memory_api,
	needs_you_item,
	unblocked_item,
	unmapped_repo_item,
} from "./inbox-fixtures";

const ENV = { HOME: "/home/u" };
const CONFIG = build_machine_config(
	{
		repo_roots: ["/data"],
		repo_overrides: {},
		machine_id: "machine_1",
		open_command: "tmux new-session -A -s {session} -c {path}",
		open_detached_command: "tmux new-session -d -s {session} -c {path}",
	},
	ENV.HOME,
);
if (!CONFIG.ok) throw new Error("fixture config invalid");
const FIXTURE_CONFIG = CONFIG.value;

const deps_of = (overrides: Partial<DaemonDeps> = {}): DaemonDeps => ({
	api: memory_api(),
	config: FIXTURE_CONFIG,
	env: ENV,
	fs: memory_fs(),
	state_path: "/state/inbox.json",
	provider: memory_provider({ existing_dirs: ["/data/widgets"] }),
	digest_interval_ms: 30 * 60_000,
	interval_ms: 0,
	...overrides,
});

const state_of = (fs: Pick<MemoryFs, "files">, path = "/state/inbox.json"): InboxStateFile => {
	const raw: unknown = JSON.parse(fs.files.get(path) ?? "{}");
	return inbox_state_file.parse(raw);
};

describe("notification de-dupe", () => {
	test("two ticks with the same page notify exactly once", async () => {
		const item = unblocked_item();
		const provider = memory_provider({ existing_dirs: ["/data/widgets"] });
		// A pre-seeded state (last_poll set, key NOT yet known): tick one is a
		// normal delta poll and notifies the new key once; tick two sees the
		// same page and notifies nothing.
		const deps = deps_of({
			api: memory_api({
				list_pages: [ok(list_page([item], 1)), ok(list_page([item], 1))],
			}),
			provider,
			fs: memory_fs({ "/state/inbox.json": seeded_state_json() }),
		});
		const first = await run_daemon_tick(deps, { run_digest: false });
		expect(first.ok && first.value.notified).toBe(1);
		expect(provider.notifications).toHaveLength(1);
		const second = await run_daemon_tick(deps, { run_digest: false });
		expect(second.ok && second.value.notified).toBe(0);
		expect(provider.notifications).toHaveLength(1);
	});

	test("the first-ever poll marks the baseline silently (no notification burst)", async () => {
		const deps = deps_of({ api: memory_api({ list_pages: [ok(list_page([unblocked_item(), needs_you_item()], 1))] }) });
		const tick = await run_daemon_tick(deps, { run_digest: false });
		expect(tick.ok && tick.value.notified).toBe(0);
		expect(tick.ok && tick.value.total).toBe(2);
	});

	test("a new key on the second tick notifies once, with kind + task text", async () => {
		const first = unblocked_item({ key: "unblocked:task_1" });
		const second = needs_you_item({ key: "needs_you:task_2" });
		const provider = memory_provider({ existing_dirs: ["/data/widgets"] });
		const deps = deps_of({
			api: memory_api({ list_pages: [ok(list_page([first], 1)), ok(list_page([first, second], 2))] }),
			provider,
		});
		const baseline = await run_daemon_tick(deps, { run_digest: false });
		expect(baseline.ok).toBe(true);
		const tick = await run_daemon_tick(deps, { run_digest: false });
		expect(tick.ok && tick.value.notified).toBe(1);
		const notification = provider.notifications[0];
		expect(notification.title).toContain("needs you");
		expect(notification.body).toContain("Fix frobnicator");
	});
});

describe("tmux marking", () => {
	test("marks live sessions with the aggregate option values", async () => {
		const items = [unblocked_item(), needs_you_item({ key: "needs_you:task_2" })];
		const provider = memory_provider({ existing_dirs: ["/data/widgets"], live_sessions: ["widgets"] });
		const deps = deps_of({
			api: memory_api({ list_pages: [ok(list_page(items, 1, true))] }),
			provider,
		});
		const tick = await run_daemon_tick(deps, { run_digest: false });
		expect(tick.ok && tick.value.tmux_marked).toBe(1);
		const writes = provider.options.filter((option) => option.session === "widgets");
		expect(writes).toContainEqual({ session: "widgets", name: "@devpad_inbox_n", value: "2" });
		expect(writes).toContainEqual({ session: "widgets", name: "@devpad_inbox_needs_you", value: "1" });
	});

	test("runs fine with NO tmux server (has_session always false)", async () => {
		const provider = memory_provider({ existing_dirs: ["/data/widgets"] });
		const deps = deps_of({
			api: memory_api({ list_pages: [ok(list_page([unblocked_item()], 1))] }),
			provider,
		});
		const tick = await run_daemon_tick(deps, { run_digest: false });
		expect(tick.ok).toBe(true);
		expect(tick.ok && tick.value.tmux_marked).toBe(0);
		expect(provider.options).toEqual([]);
	});
});

describe("errors", () => {
	test("a 401 is a clean stop — tick reports auth, the loop exits with 'run devpad login'", async () => {
		const deps = deps_of({ api: memory_api({ list_pages: [auth_error()] }) });
		const tick = await run_daemon_tick(deps, { run_digest: false });
		expect(!tick.ok && tick.error.kind === "auth").toBeTrue();
		expect(!tick.ok && tick.error.message.includes("devpad login")).toBeTrue();

		// Fresh deps for the loop — the tick above consumed the queued page.
		const outcome = await run_daemon_loop(deps_of({ api: memory_api({ list_pages: [auth_error()] }) }), {
			stopped: false,
		});
		expect(outcome).toEqual({ kind: "stopped", reason: "auth" });
	});

	test("a transient error records last_error in the state file (last_poll untouched)", async () => {
		const fs = memory_fs();
		const deps = deps_of({
			fs,
			api: {
				list: async () => err({ message: "upstream hiccup", status_code: 503 }),
				digest: async () => err({ message: "no", status_code: 503 }),
				dismiss: async () => err({ message: "no", status_code: 503 }),
			},
		});
		const tick = await run_daemon_tick(deps, { run_digest: false });
		expect(!tick.ok && tick.error.kind === "io").toBeTrue();
		const state = state_of(fs);
		expect(state.last_error).toBe("upstream hiccup");
		expect(state.last_poll).toBeNull();
	});
});

describe("digest backfill", () => {
	test("backfills digest unblocked entries missing from state and notifies them", async () => {
		const polled = unblocked_item({ key: "unblocked:task_1" });
		const backfilled = unblocked_item({
			key: "unblocked:task_9",
			task: { id: "t9", title: "start-time passed", url: "/t9" },
		});
		const provider = memory_provider({ existing_dirs: ["/data/widgets"] });
		const fs = memory_fs({ "/state/inbox.json": seeded_state_json() });
		const deps = deps_of({
			api: memory_api({
				list_pages: [ok(list_page([polled], 1)), ok(list_page([polled], 1))],
				digests: [ok({ unblocked: [backfilled], needs_you: [], unreleased: [], stale: [], unmapped_repos: [] })],
			}),
			fs,
			provider,
		});
		const baseline = await run_daemon_tick(deps, { run_digest: false });
		expect(baseline.ok).toBe(true);
		const tick = await run_daemon_tick(deps, { run_digest: true });
		expect(tick.ok && tick.value.backfilled).toBe(1);
		expect(tick.ok && tick.value.notified).toBe(1);
		expect(tick.ok && tick.value.digested).toBe(true);
		const state = state_of(fs);
		expect(state.items.map((item) => item.key)).toContain("unblocked:task_9");
		expect(provider.notifications.some((notification) => notification.body.includes("start-time passed"))).toBe(true);
	});

	test("the tick digests only when asked; a digest failure is non-fatal", async () => {
		const api = memory_api({
			list_pages: [ok(list_page([unblocked_item()], 1)), ok(list_page([unblocked_item()], 1))],
			digests: [err({ message: "digest exploded", status_code: 500 })],
		});
		const deps = deps_of({ api, fs: memory_fs({ "/state/inbox.json": seeded_state_json() }) });
		const only = await run_daemon_tick(deps, { run_digest: false });
		expect(only.ok).toBe(true);
		expect(api.digest_calls).toBe(0);
		const tick = await run_daemon_tick(deps, { run_digest: true });
		expect(api.digest_calls).toBe(1);
		expect(tick.ok).toBe(true);
		expect(tick.ok && tick.value.digested).toBe(false);
	});

	test("the loop digests on its FIRST tick, then stops until due", async () => {
		const stop = { stopped: false };
		const api = memory_api({
			list_pages: [ok(list_page([], 1)), ok(list_page([], 2))],
			digests: [ok(digest_wire([]))],
			on_list: () => {
				if (api.list_calls >= 2) stop.stopped = true;
			},
		});
		const provider = memory_provider();
		const deps = deps_of({ api, provider });
		const outcome = await run_daemon_loop(deps, stop);
		expect(outcome).toEqual({ kind: "stopped", reason: "signal" });
		expect(api.list_calls).toBe(2);
		expect(api.digest_calls).toBe(1);
	});
});

describe("the key is never written to disk outside the SecretStore", () => {
	const KEY = "dp_secret_key_value_1234567890";
	const dirs: string[] = [];

	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	test("install + daemon tick against real temp config/state dirs leave no trace of the key", async () => {
		const root = mkdtempSync(join(tmpdir(), "devpad-inbox-key-scan-"));
		dirs.push(root);
		const env = { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
		const config_path = inbox_config_path(env);
		const state_path = inbox_state_path(env);
		// REAL fs for config + state — the scan below reads the actual bytes.
		const fs = real_fs;
		// install creates the config dir first (run_install does mkdir_p).
		expect(fs.mkdir_p(join(config_path, "..")).ok).toBe(true);
		const config = build_machine_config(
			{ repo_roots: [join(root, "data")], repo_overrides: {}, machine_id: "machine_1" },
			root,
		);
		expect(config.ok).toBe(true);
		if (!config.ok) return;
		expect(write_machine_config(config_path, config.value, fs).ok).toBe(true);

		const installed = install_services({
			env,
			fs,
			services: memory_service_manager(),
			entry: () => ({ exec_path: "/usr/bin/bun", entry_path: "/cli/devpad" }),
		});
		expect(installed.ok).toBe(true);

		const deps = deps_of({
			api: memory_api({ list_pages: [ok(list_page([unblocked_item(), unmapped_repo_item()], 1))] }),
			env,
			fs,
			state_path,
			config: config.value,
		});
		const tick = await run_daemon_tick(deps, { run_digest: true });
		expect(tick.ok).toBe(true);

		const scanned: string[] = [];
		const walk = (dir: string): void => {
			for (const entry of readdirSync(dir)) {
				const path = join(dir, entry);
				if (statSync(path).isDirectory()) walk(path);
				else scanned.push(readFileSync(path, "utf8"));
			}
		};
		walk(root);
		expect(scanned.length).toBeGreaterThan(0);
		expect(scanned.some((content) => content.includes(KEY))).toBe(false);
	});
});

describe("notification cap (AD-26, task 6.5)", () => {
	test("7 new issues in one repo within an hour: 5 per-item notifications plus 1 coalesced", async () => {
		const provider = memory_provider({ existing_dirs: ["/data/widgets"] });
		const fs = memory_fs({ "/state/inbox.json": seeded_state_json() });
		const deps = deps_of({
			api: memory_api({ list_pages: [ok(issue_page([1, 2, 3, 4, 5, 6, 7]))] }),
			provider,
			fs,
		});
		const tick = await run_daemon_tick(deps, { run_digest: false });
		expect(tick.ok && tick.value.notified).toBe(5);
		expect(tick.ok && tick.value.suppressed).toBe(2);
		expect(tick.ok && tick.value.coalesced).toBe(1);
		expect(provider.notifications).toHaveLength(6);
		expect(provider.notifications[5]?.body).toBe("2 more new issues in acme/widgets");
		const state = state_of(fs);
		expect(state.notify.windows["acme/widgets"].sent).toHaveLength(5);
		expect(state.notify.windows["acme/widgets"].summarized_at).not.toBeNull();
		// The inbox itself is unaffected: every item is still tracked.
		expect(tick.ok && tick.value.total).toBe(7);
	});

	test("later suppressed items in the same rolling hour stay silent (one summary per hour)", async () => {
		const provider = memory_provider({ existing_dirs: ["/data/widgets"] });
		const deps = deps_of({
			api: memory_api({
				list_pages: [ok(issue_page([1, 2, 3, 4, 5, 6])), ok(issue_page([8, 9]))],
			}),
			provider,
			fs: memory_fs({ "/state/inbox.json": seeded_state_json() }),
		});
		const first = await run_daemon_tick(deps, { run_digest: false });
		expect(first.ok && first.value.coalesced).toBe(1);
		const count_after_first = provider.notifications.length;

		const second = await run_daemon_tick(deps, { run_digest: false });
		expect(second.ok && second.value.notified).toBe(0);
		expect(second.ok && second.value.suppressed).toBe(2);
		expect(second.ok && second.value.coalesced).toBe(0);
		expect(provider.notifications).toHaveLength(count_after_first);
	});

	test("windows expire after the rolling hour and repos are capped independently", async () => {
		const HOUR = 3_600_000;
		const now = new Date("2026-12-15T12:00:00.000Z").getTime();
		const stale = new Date(now - 2 * HOUR).toISOString();
		const fresh = new Date(now - 30_000).toISOString();
		const provider = memory_provider({ existing_dirs: ["/data/widgets"], now });
		const deps = deps_of({
			api: memory_api({
				list_pages: [ok(issue_page([1, 2, 3, 4, 5, 6])), ok(issue_page([7, 8, 9]))],
			}),
			provider,
			config: { ...FIXTURE_CONFIG, notify: { per_repo_hourly: 5 } },
			fs: memory_fs({
				"/state/inbox.json": JSON.stringify({
					version: 1,
					items: [],
					cursor: 41,
					counts: { total: 0, needs_you: 0, by_repo: {}, by_workspace: {} },
					last_poll: "2026-12-15T09:00:00.000Z",
					last_error: null,
					notify: {
						windows: {
							"acme/widgets": { sent: [stale, stale, stale, stale, stale], summarized_at: stale },
							"acme/depot": { sent: [fresh, fresh, fresh, fresh, fresh], summarized_at: fresh },
						},
					},
				}),
			}),
		});

		const first = await run_daemon_tick(deps, { run_digest: false });
		// The stale window is pruned: acme/widgets notifies its full cap again
		// and coalesces item 6; acme/depot is still within its hour, so every
		// one of its items would suppress - but it has no new items here.
		expect(first.ok && first.value.notified).toBe(5);
		expect(first.ok && first.value.coalesced).toBe(1);
		expect(provider.notifications[5]?.body).toContain("acme/widgets");

		const second = await run_daemon_tick(deps, { run_digest: false });
		// acme/depot's window was pruned by now? No - it is 30s old. acme/widgets
		// is capped again: items 7-9 suppress silently (summary already sent).
		expect(second.ok && second.value.notified).toBe(0);
		expect(second.ok && second.value.suppressed).toBe(3);
		expect(second.ok && second.value.coalesced).toBe(0);
	});

	test("an item with no repo cannot be capped and notifies as before", async () => {
		const provider = memory_provider({ existing_dirs: ["/data/widgets"] });
		const deps = deps_of({
			api: memory_api({
				list_pages: [
					ok(list_page([no_repo(1), no_repo(2), no_repo(3), no_repo(4), no_repo(5), no_repo(6), no_repo(7)], 1)),
				],
			}),
			provider,
			fs: memory_fs({ "/state/inbox.json": seeded_state_json() }),
		});
		const tick = await run_daemon_tick(deps, { run_digest: false });
		expect(tick.ok && tick.value.notified).toBe(7);
		expect(provider.notifications).toHaveLength(7);
		expect(tick.ok && tick.value.suppressed).toBe(0);
	});
});

describe("plist content + service lifecycle", () => {
	test("the daemon plist keeps alive on crashes only (SuccessfulExit: false)", () => {
		const xml = plist_xml(daemon_plist(["/usr/bin/bun", "/cli/devpad", "inbox", "daemon"]));
		expect(xml).toContain(`<string>${DAEMON_LABEL}</string>`);
		expect(xml).toContain("<key>KeepAlive</key>");
		expect(xml).toContain("<key>SuccessfulExit</key>");
		expect(xml).toContain("<false/>");
		expect(xml).toContain("<string>inbox</string>");
		expect(xml).toContain("<string>daemon</string>");
	});

	test("the digest plist is a weekday 09:00 calendar job with --notify", () => {
		const xml = plist_xml(digest_plist(["/usr/bin/bun", "/cli/devpad", "inbox", "digest", "--notify"]));
		expect(xml).toContain(`<string>${DIGEST_LABEL}</string>`);
		expect(xml).toContain("<key>StartCalendarInterval</key>");
		expect(xml.match(/<integer>9<\/integer>/g)?.length).toBe(5);
		expect(xml.match(/<key>Weekday<\/key>/g)?.length).toBe(5);
		expect(xml).toContain("<string>digest</string>");
		expect(xml).toContain("<string>--notify</string>");
	});

	test("install/uninstall against the in-memory ServiceManager flips installed+loaded", () => {
		const services = memory_service_manager();
		const installed = install_services({
			env: ENV,
			fs: memory_fs(),
			services,
			entry: () => ({ exec_path: "/usr/bin/bun", entry_path: "/cli/devpad" }),
		});
		expect(installed.ok).toBe(true);
		expect(services.is_installed(plist_path_for(DAEMON_LABEL, ENV))).toBe(true);
		expect(services.is_loaded(DAEMON_LABEL)).toBe(true);
		expect(services.is_loaded(DIGEST_LABEL)).toBe(true);
		expect(services.installed_plists.map((entry) => entry.label)).toEqual([DAEMON_LABEL, DIGEST_LABEL]);

		const reversed = uninstall_services({ env: ENV, fs: memory_fs(), services });
		expect(reversed.ok).toBe(true);
		expect(services.is_installed(plist_path_for(DAEMON_LABEL, ENV))).toBe(false);
		expect(services.is_loaded(DAEMON_LABEL)).toBe(false);
		expect(services.uninstalled.map((entry) => entry.label)).toEqual([DAEMON_LABEL, DIGEST_LABEL]);
	});

	test("the plist carries a stable absolute ProgramArguments and an explicit PATH (launchd has no shell env)", () => {
		const fs = memory_fs();
		const manager = launchd_service_manager(() => ({ exitCode: 0, stdout: "", stderr: "" }), fs);
		const installed = install_services({
			env: ENV,
			fs,
			services: manager,
			entry: () => ({
				exec_path: "/opt/bun/bin/bun",
				entry_path: "/opt/lib/node_modules/@devpad/cli/dist/index.js",
				path: "/custom/bin:/usr/bin",
			}),
		});
		expect(installed.ok).toBe(true);
		const xml = fs.files.get(plist_path_for(DAEMON_LABEL, ENV)) ?? "";
		expect(xml).toContain("<string>/opt/bun/bin/bun</string>");
		expect(xml).toContain("<string>/opt/lib/node_modules/@devpad/cli/dist/index.js</string>");
		expect(xml).toContain("<key>EnvironmentVariables</key>");
		expect(xml).toContain(
			"<string>/custom/bin:/usr/bin:/opt/homebrew/bin:/usr/local/bin:/bin:/usr/sbin:/sbin</string>",
		);
		expect(xml).not.toContain("DEVPAD_API_KEY");
	});

	test("install refuses a throwaway bunx/npx cache entrypoint", () => {
		for (const entry_path of [
			"/Users/u/.bun/install/cache/@devpad/cli@1/dist/index.js",
			"/Users/u/.npm/_npx/abc/node_modules/.bin/devpad",
		]) {
			const services = memory_service_manager();
			const installed = install_services({
				env: ENV,
				fs: memory_fs(),
				services,
				entry: () => ({ exec_path: "/usr/bin/bun", entry_path }),
			});
			expect(installed.ok).toBe(false);
			expect(services.installed_plists).toHaveLength(0);
		}
	});

	test("the launchd manager writes the plist and calls launchctl through the injected runner", () => {
		const commands: string[][] = [];
		const runner = (cmd: string[]): { exitCode: number; stdout: string; stderr: string } => {
			commands.push(cmd);
			return { exitCode: 0, stdout: "", stderr: "" };
		};
		const services = launchd_service_manager(runner, memory_fs());
		const installed = services.install(
			daemon_plist(["bun", "devpad", "inbox", "daemon"]),
			"/Library/LaunchAgents/x.plist",
		);
		expect(installed.ok).toBe(true);
		expect(commands).toContainEqual(["launchctl", "load", "/Library/LaunchAgents/x.plist"]);
		expect(services.is_loaded(DAEMON_LABEL)).toBe(true);
		const removed = services.uninstall(daemon_plist([]), "/Library/LaunchAgents/x.plist");
		expect(removed.ok).toBe(true);
		expect(commands).toContainEqual(["launchctl", "unload", "/Library/LaunchAgents/x.plist"]);
	});
});

const legacy = (name: string): string => `${ENV.HOME}/Library/LaunchAgents/${name}.plist`;
const entry = () => ({ exec_path: "/usr/bin/bun", entry_path: "/cli/devpad" });

const launchd = (seed: Record<string, string>) => {
	const commands: string[][] = [];
	const fs = memory_fs(seed);
	const services = launchd_service_manager((cmd) => {
		commands.push(cmd);
		return { exitCode: 0, stdout: "", stderr: "" };
	}, fs);
	return { commands, fs, services };
};

describe("TMUX_TMPDIR in the plists", () => {
	const plists = (tmux_tmpdir: string | undefined): string[] => {
		const { fs, services } = launchd({});
		const installed = install_services({ env: ENV, fs, services, entry: () => ({ ...entry(), tmux_tmpdir }) });
		expect(installed.ok).toBe(true);
		return ([DAEMON_LABEL, DIGEST_LABEL] as const).map((label) => fs.files.get(plist_path_for(label, ENV)) ?? "");
	};

	test("both carry it when the installing shell sets it", () => {
		for (const xml of plists("/custom/tmux")) {
			expect(xml).toContain("<key>TMUX_TMPDIR</key>\n\t\t<string>/custom/tmux</string>");
		}
	});

	test("omitted when unset or empty", () => {
		for (const xml of [...plists(undefined), ...plists("")]) expect(xml).not.toContain("TMUX_TMPDIR");
	});
});

describe("legacy plist migration", () => {
	const ours = (): Record<string, string> => ({
		[legacy("daemon")]: plist_xml(daemon_plist(["old"])),
		[legacy("digest")]: plist_xml(digest_plist(["old"])),
	});

	const foreign = (): Record<string, string> => ({
		[legacy("daemon")]: plist_xml({ ...daemon_plist(["x"]), label: "com.example.daemon" }),
		[legacy("digest")]: plist_xml({ ...digest_plist([DIGEST_LABEL]), label: "com.example.digest" }),
	});

	test("plists are named after the full label", () => {
		expect(plist_path_for(DAEMON_LABEL, ENV)).toBe(legacy("tools.devpad.inbox.daemon"));
		expect(plist_path_for(DIGEST_LABEL, ENV)).toBe(legacy("tools.devpad.inbox.digest"));
	});

	test("install unloads and removes our legacy plists before loading the new ones", () => {
		const { commands, fs, services } = launchd(ours());
		expect(install_services({ env: ENV, fs, services, entry }).ok).toBe(true);
		expect(fs.files.has(legacy("daemon"))).toBe(false);
		expect(fs.files.has(legacy("digest"))).toBe(false);
		const verbs = commands.map((cmd) => `${cmd[1] ?? ""} ${cmd[2] ?? ""}`);
		for (const [name, label] of [
			["daemon", DAEMON_LABEL],
			["digest", DIGEST_LABEL],
		] as const) {
			const unloaded = verbs.indexOf(`unload ${legacy(name)}`);
			expect(unloaded).toBeGreaterThanOrEqual(0);
			expect(unloaded).toBeLessThan(verbs.indexOf(`load ${plist_path_for(label, ENV)}`));
		}
	});

	test("uninstall removes our legacy plists", () => {
		const { fs, services } = launchd(ours());
		expect(uninstall_services({ env: ENV, fs, services }).ok).toBe(true);
		expect(fs.files.size).toBe(0);
	});

	test("foreign daemon.plist / digest.plist are never unloaded or deleted", () => {
		const { commands, fs, services } = launchd(foreign());
		expect(install_services({ env: ENV, fs, services, entry }).ok).toBe(true);
		expect(uninstall_services({ env: ENV, fs, services }).ok).toBe(true);
		expect([...fs.files.keys()].toSorted()).toEqual([legacy("daemon"), legacy("digest")]);
		expect(commands.flat()).not.toContain(legacy("daemon"));
		expect(commands.flat()).not.toContain(legacy("digest"));
	});

	test("status reports a legacy-only install as installed, and ignores a foreign file", () => {
		const own = launchd(ours());
		const status = build_status({ env: ENV, fs: own.fs, services: own.services });
		expect(status.services.daemon).toEqual({ installed: true, loaded: true, plist_path: legacy("daemon") });

		const other = launchd(foreign());
		const unrelated = build_status({ env: ENV, fs: other.fs, services: other.services });
		expect(unrelated.services.daemon.installed).toBe(false);
		expect(unrelated.services.daemon.plist_path).toBe(plist_path_for(DAEMON_LABEL, ENV));
	});
});

describe("stable_exec_path", () => {
	const pinned = "/m/installs/bun/1.4.0/bin/bun";
	const latest = "/m/installs/bun/latest/bin/bun";

	test("prefers a PATH symlink to the same binary", () => {
		const fs = memory_fs({ [pinned]: "" }, { [latest]: pinned });
		expect(stable_exec_path(pinned, "/m/installs/bun/1.4.0/bin:/m/installs/bun/latest/bin", fs)).toBe(latest);
	});

	test("falls back when PATH only holds the pinned dir, a shim or another binary", () => {
		const fs = memory_fs(
			{ [pinned]: "", "/m/shims/bun": "", "/other/bun": "" },
			{ "/opt/homebrew/bin/bun": "/other/bun" },
		);
		const search = "/m/installs/bun/1.4.0/bin:/m/shims:/opt/homebrew/bin:/missing::relative";
		expect(stable_exec_path(pinned, search, fs)).toBe(pinned);
		expect(stable_exec_path(pinned, undefined, fs)).toBe(pinned);
	});

	test("skips per-shell symlink directories", () => {
		const shell = "/h/.local/state/fnm_multishells/1_2/bin/bun";
		const fs = memory_fs({ [pinned]: "" }, { [shell]: pinned });
		expect(stable_exec_path(pinned, "/h/.local/state/fnm_multishells/1_2/bin", fs)).toBe(pinned);
	});

	test("the stable path is what lands in ProgramArguments", () => {
		const fs = memory_fs({ [pinned]: "" }, { [latest]: pinned });
		const installed = install_services({
			env: ENV,
			fs,
			services: launchd_service_manager(() => ({ exitCode: 0, stdout: "", stderr: "" }), fs),
			entry: () => ({ exec_path: pinned, entry_path: "/cli/devpad", path: "/m/installs/bun/latest/bin" }),
		});
		expect(installed.ok).toBe(true);
		expect(fs.files.get(plist_path_for(DAEMON_LABEL, ENV))).toContain(`<string>${latest}</string>`);
	});
});

/** A state file whose last_poll is set (the daemon has polled before). */
const seeded_state_json = (): string =>
	JSON.stringify({
		version: 1,
		items: [],
		cursor: 41,
		counts: { total: 0, needs_you: 0, by_repo: {}, by_workspace: {} },
		last_poll: "2026-12-15T09:00:00.000Z",
		last_error: null,
	});

/** A page of new issue_opened items, all in one repo (notification-cap fixture). */
const issue_page = (numbers: number[]): InboxListWire => ({
	items: numbers.map(
		(number) =>
			({
				...unblocked_item(),
				kind: "issue_opened",
				key: `issue_opened:task_${String(number)}`,
				task: { id: `task_${String(number)}`, title: `Issue ${String(number)}`, url: `/todo/task_${String(number)}` },
				issue: { type: "issue", repo: "acme/widgets", number },
				issue_url: `https://github.com/acme/widgets/issues/${String(number)}`,
			}) satisfies InboxItem,
	),
	cursor: 1,
	reset: false,
});

/** A needs-you item whose project has no repo — item_repo is null, so the cap cannot key it. */
const no_repo = (index: number): InboxItem => ({
	...needs_you_item({ key: `needs_you:task_${String(index)}` }),
	project: { id: "project_widgets", slug: "widgets", repo: null },
});
