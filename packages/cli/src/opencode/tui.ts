/**
 * @module @devpad/cli/opencode/tui
 *
 * TUI part of the devpad inbox plugin (AD-17), exported as
 * `@devpad/cli/tui`. All local, no network: polls the daemon's state file
 * (`inbox_state_path`), matches items to THIS TUI's directory or one of its
 * repo's worktrees (git common dir), toasts once per item key across TUIs
 * (durable, live-synced storage), and delivers on accept through
 * `session.prompt({ delivery: "queue" })` with a deterministic
 * `msg_devpad_*` id — the server inbox owns queueing, durability and
 * idempotency. devpad is written to ONLY through CLI verbs
 * (`devpad inbox accept|dismiss`); the plugin never touches the API, keys,
 * or the state file.
 */

import * as node_fs from "node:fs";
import { resolve } from "node:path";
import { err, ok, try_catch, try_catch_async, type Result } from "@f0rbit/corpus";
import {
	inbox_entries,
	type InboxEntry,
	type InboxItem,
	type InboxMachineConfig,
	type InboxStateFile,
} from "@devpad/schema/inbox";
import type { Plugin } from "@opencode/plugin/tui";
import { inbox_config_path, inbox_state_path } from "../inbox/paths";
import { env_from_process, type DirEnv } from "../inbox/runtime";
import {
	item_label,
	item_line,
	item_repo,
	matches_directory,
	message_id_for,
	new_keys,
	parse_machine_config,
	parse_state,
	pending_prompt,
	resolve_workspace,
	toast_message,
} from "./state";

const POLL_MS = 5_000;
const SEEN_CAP = 500;

const is_dir = (path: string): boolean => {
	const checked = try_catch(
		() => node_fs.statSync(path).isDirectory(),
		(error: unknown) => error,
	);
	return checked.ok && checked.value;
};

// The opencode TUI is outside devpad's logging stack; console.error is this
// plugin's only diagnostic channel (scoped eslint override).
const report = (what: string, error: unknown): void => {
	console.error(`[devpad-inbox] ${what}: ${String(error)}`);
};

/** Attaches a visible catch — no promise is left floating. */
const report_promise = (what: string, promise: Promise<unknown>): void => {
	promise.catch((error: unknown) => {
		report(what, error);
	});
};

const read_text = (path: string): Result<string, string> =>
	try_catch(
		() => node_fs.readFileSync(path, "utf8"),
		(error: unknown) => `${path}: ${String(error)}`,
	);

const run_cli = async (args: readonly string[]): Promise<Result<void, string>> => {
	const spawned = try_catch(
		() => Bun.spawn(["devpad", ...args], { stdout: "ignore", stderr: "pipe" }),
		(error: unknown) => error,
	);
	if (!spawned.ok) return err(`devpad CLI unavailable: ${String(spawned.error)}`);
	const code = await try_catch_async(
		() => spawned.value.exited,
		(error: unknown) => error,
	);
	if (!code.ok) return err(`devpad ${args[0]} crashed: ${String(code.error)}`);
	if (code.value !== 0) {
		const stderr = await try_catch_async(
			() => new Response(spawned.value.stderr).text(),
			(error: unknown) => `stderr unreadable: ${String(error)}`,
		);
		const detail = stderr.ok ? stderr.value.trim().slice(0, 200) : stderr.error;
		return err(`devpad ${args[0]} exited ${String(code.value)}${detail === "" ? "" : `: ${detail}`}`);
	}
	return ok(undefined);
};

const plugin: Plugin.Definition = {
	id: "devpad.inbox.tui",
	setup(context) {
		const env: DirEnv = env_from_process();
		const state_path = inbox_state_path(env);
		const config_path = inbox_config_path(env);

		const [seen, update_seen] = context.storage.store<{ keys: string[] }>("seen", {
			initial: { keys: [] },
		});
		const [pending, update_pending] = context.storage.store<{ items: Record<string, InboxItem> }>("pending", {
			initial: { items: {} },
		});

		let common_dir_cache: { directory: string; value: string | null } | null = null;

		const load_state = (): InboxStateFile | null => {
			const raw = read_text(state_path);
			if (!raw.ok) {
				if (!raw.error.includes("ENOENT")) report("state file read failed", raw.error);
				return null;
			}
			const parsed = parse_state(raw.value);
			if (!parsed.ok) {
				report("state file rejected", parsed.error);
				return null;
			}
			return parsed.value;
		};

		const load_config = (): InboxMachineConfig | null => {
			const raw = read_text(config_path);
			if (!raw.ok) return null;
			const parsed = parse_machine_config(raw.value);
			if (!parsed.ok) {
				report("machine config rejected", parsed.error);
				return null;
			}
			return parsed.value;
		};

		const directory_now = (): string => context.location?.directory ?? context.data.location.default().directory;

		/** `git rev-parse --git-common-dir` for the directory, cached per directory. */
		const common_dir_of = (directory: string): string | null => {
			if (common_dir_cache !== null && common_dir_cache.directory === directory) return common_dir_cache.value;
			let value: string | null = null;
			const spawned = try_catch(
				() =>
					Bun.spawnSync(["git", "-C", directory, "rev-parse", "--git-common-dir"], {
						stdout: "pipe",
						stderr: "ignore",
					}),
				(error: unknown) => error,
			);
			if (spawned.ok && spawned.value.exitCode === 0) {
				const raw = spawned.value.stdout.toString().trim();
				if (raw !== "") value = raw.startsWith("/") ? raw : resolve(directory, raw);
			}
			common_dir_cache = { directory, value };
			return value;
		};

		const workspace_for = (item: InboxEntry, config: InboxMachineConfig | null): string | null => {
			const repo = item_repo(item);
			if (repo === null || config === null) return null;
			return resolve_workspace(repo, config, env, is_dir);
		};

		/** Items of `state` whose repo resolves to this directory or one of its worktrees. */
		const matching_items = (state: InboxStateFile, directory: string): InboxEntry[] => {
			const config = load_config();
			const common_dir = common_dir_of(directory);
			const by_repo = new Map<string, string | null>();
			const matched: InboxEntry[] = [];
			for (const item of inbox_entries(state)) {
				const repo = item_repo(item);
				if (repo === null) continue;
				let workspace = by_repo.get(repo);
				if (workspace === undefined) {
					workspace = workspace_for(item, config);
					by_repo.set(repo, workspace);
				}
				if (workspace === null) continue;
				if (matches_directory(directory, workspace, common_dir)) matched.push(item);
			}
			return matched;
		};

		const target_session_id = (): string | null => {
			const route = context.ui.router.current();
			return route.type === "session" ? route.sessionID : null;
		};

		const mark_seen = (key: string): void => {
			report_promise(
				"seen update",
				update_seen((draft) => {
					if (!draft.keys.includes(key)) draft.keys.push(key);
					draft.keys = draft.keys.slice(-SEEN_CAP);
				}),
			);
		};

		/** Queue-until-idle delivery with a deterministic id: idempotent per key. */
		const deliver = async (item: InboxItem, session_id: string): Promise<boolean> => {
			const sent = await try_catch_async(
				() =>
					context.client.session.prompt({
						sessionID: session_id,
						id: message_id_for(item.key),
						text: pending_prompt(item),
						delivery: "queue",
						metadata: { devpad_inbox: item.key },
					}),
				(error: unknown) => error,
			);
			if (!sent.ok) {
				report(`prompt for ${item.key} failed`, sent.error);
				return false;
			}
			const acked = await run_cli(["inbox", "accept", item.key]);
			if (!acked.ok) report(`accept ${item.key} failed (prompt already delivered)`, acked.error);
			context.ui.toast.show({
				title: "devpad inbox",
				message: `${item_label(item)} started`,
				variant: "success",
			});
			return true;
		};

		const deliver_pending = async (): Promise<void> => {
			const entries = Object.entries(pending.items);
			if (entries.length === 0) return;
			const session_id = target_session_id();
			if (session_id === null) return;
			const session = context.data.session.get(session_id);
			const directory = session?.location.directory ?? context.location?.directory ?? null;
			if (directory === null) return;
			const config = load_config();
			const common_dir = common_dir_of(directory);
			for (const [key, item] of entries) {
				const workspace = workspace_for(item, config);
				if (workspace === null || !matches_directory(directory, workspace, common_dir)) continue;
				if (await deliver(item, session_id)) {
					report_promise(
						"pending update",
						update_pending((draft) => {
							draft.items = Object.fromEntries(Object.entries(draft.items).filter(([entry_key]) => entry_key !== key));
						}),
					);
				}
			}
		};

		const tick = async (): Promise<void> => {
			const state = load_state();
			if (state === null) return;
			const matched = matching_items(state, directory_now());
			const fresh = new_keys(matched, new Set(seen.keys));
			for (const item of matched) {
				if (!fresh.includes(item.key)) continue;
				context.ui.toast.show({ title: "devpad inbox", message: toast_message(item) });
			}
			if (fresh.length > 0) {
				report_promise(
					"seen update",
					update_seen((draft) => {
						draft.keys = [...draft.keys, ...fresh].slice(-SEEN_CAP);
					}),
				);
			}
			await deliver_pending();
		};

		/** A review is decided on its page: open it, never prompt an agent with it. */
		const open_review = async (item: InboxEntry): Promise<void> => {
			const opened = await run_cli(["inbox", "accept", item.key]);
			if (opened.ok) {
				mark_seen(item.key);
				return;
			}
			report(`open ${item.key} failed`, opened.error);
			context.ui.toast.show({
				title: "devpad inbox",
				message: "could not open the page — check the devpad CLI",
				variant: "error",
			});
		};

		const accept = async (item: InboxEntry): Promise<void> => {
			if (item.kind === "review") {
				await open_review(item);
				return;
			}
			if (item.kind === "unmapped_repo") {
				mark_seen(item.key);
				context.ui.toast.show({
					title: "devpad inbox",
					message: `${item.repo} is unmapped — link it to a devpad project first`,
					variant: "warning",
				});
				return;
			}
			const session_id = target_session_id();
			if (session_id === null) {
				report_promise(
					"pending update",
					update_pending((draft) => {
						draft.items[item.key] = item;
					}),
				);
				mark_seen(item.key);
				context.ui.toast.show({
					title: "devpad inbox",
					message: `${item_label(item)} accepted — starts when you open a session here`,
					variant: "info",
				});
				return;
			}
			if (await deliver(item, session_id)) mark_seen(item.key);
		};

		const dismiss = async (item: InboxEntry): Promise<void> => {
			const acked = await run_cli(["inbox", "dismiss", item.key]);
			if (acked.ok) {
				mark_seen(item.key);
				context.ui.toast.show({
					title: "devpad inbox",
					message: `${item_label(item)} dismissed`,
					variant: "info",
				});
				return;
			}
			report(`dismiss ${item.key} failed`, acked.error);
			context.ui.toast.show({
				title: "devpad inbox",
				message: "dismiss failed — check the devpad CLI",
				variant: "error",
			});
		};

		const act_for = (items: readonly InboxEntry[], key: string, action: "accept" | "dismiss"): void => {
			context.ui.dialog.clear();
			const chosen = items.find((entry) => entry.key === key);
			if (chosen === undefined) return;
			report_promise(`${action} ${key}`, action === "accept" ? accept(chosen) : dismiss(chosen));
		};

		const open_inbox = async (): Promise<void> => {
			const state = load_state();
			if (state === null) {
				context.ui.toast.show({
					title: "devpad inbox",
					message: "no state — install the daemon with `devpad inbox install`",
					variant: "warning",
				});
				return;
			}
			const items = matching_items(state, directory_now());
			if (items.length === 0) {
				await context.ui.dialog.alert({
					title: "devpad inbox",
					message:
						"Nothing for this directory. Unblocked tasks, GitHub issues and anything waiting on you show up here.",
				});
				return;
			}
			const selected = await context.ui.dialog.select({
				title: "devpad inbox",
				options: items.map((item) => ({
					title: item_line(item),
					value: item.key,
					description: item.kind === "review" ? item.path : (item.task?.url ?? undefined),
				})),
				actions: [
					{
						bind: "ctrl+a",
						title: "Accept",
						onTrigger: (value) => {
							act_for(items, value, "accept");
						},
					},
					{
						bind: "ctrl+d",
						title: "Dismiss",
						onTrigger: (value) => {
							act_for(items, value, "dismiss");
						},
					},
				],
			});
			if (selected !== undefined) act_for(items, selected, "accept");
		};

		context.keymap.layer(() => ({
			mode: "global",
			commands: [
				{
					id: "devpad.inbox.inbox",
					title: "devpad inbox",
					group: "devpad",
					slash: { name: "inbox" },
					run: () => {
						report_promise("open inbox", open_inbox());
					},
				},
			],
		}));

		const run_tick = (): void => {
			report_promise("tick", tick());
		};
		run_tick();
		const timer = setInterval(run_tick, POLL_MS);
		return () => {
			clearInterval(timer);
		};
	},
};

export default plugin;
