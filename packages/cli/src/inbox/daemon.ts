/**
 * @module @devpad/cli/inbox/daemon
 *
 * devpad-inbox (task 3.2, AD-15) — the AD-15 loop. One network poller per
 * machine: each tick makes ONE `client.inbox.list(cursor)` call, merges the
 * answer into the state file (atomic temp+rename), marks matching LIVE tmux
 * sessions with `@devpad_inbox_n` / `@devpad_inbox_needs_you`, and notifies
 * once per NEW item key. Everything machine-side (tmux, notifications,
 * filesystem, clock, sleep) arrives through `MachineProvider`.
 *
 * Known server gap (task 3.1): a task unblocked only by its last child
 * finishing, or by `start_time` passing, emits no event. Every
 * `digest_interval_ms` (default 30 min) the loop also calls
 * `client.inbox.digest()` and backfills `unblocked` entries missing from
 * state, keyed by the same item-key de-dupe.
 *
 * A 401 is a clean stop: the loop returns and the command exits 0, so the
 * daemon's launchd KeepAlive (`SuccessfulExit: false`) does NOT restart it
 * into a hot loop — the message tells the user to run `devpad login`.
 */

import { err, ok, type Result } from "@f0rbit/corpus";
import type { ApiResult } from "@devpad/api";
import type {
	InboxDigestWire,
	InboxItem,
	InboxListWire,
	InboxMachineConfig,
	InboxStateFile,
} from "@devpad/schema/inbox";
import type { DirEnv, FsLike } from "./runtime.js";
import { read_state, backfill_digest, merge_list, write_state_atomic, type StateContext } from "./state.js";
import { item_repo } from "./state.js";
import { session_name_for, resolve_workspace } from "./workspace.js";
import { run_auto_tick, type AutoDeps } from "./auto.js";
import type { MachineProvider } from "./provider.js";

export const POLL_INTERVAL_MS = 60_000;
export const MAX_BACKOFF_MS = 10 * 60_000;
export const DIGEST_INTERVAL_MS = 30 * 60_000;

export type InboxApi = {
	list: (cursor?: number | null) => Promise<ApiResult<InboxListWire>>;
	digest: () => Promise<ApiResult<InboxDigestWire>>;
	dismiss: (key: string) => Promise<ApiResult<{ ok: true; key: string }>>;
};

export type DaemonDeps = {
	api: InboxApi;
	config: InboxMachineConfig;
	env: DirEnv;
	fs: FsLike;
	state_path: string;
	provider: MachineProvider;
	/** How often the digest backfill runs (ms); 0 = every tick. */
	digest_interval_ms: number;
	/** Poll cadence (ms). */
	interval_ms: number;
	/** Auto mode (task 4.3, AD-16) — absent when the caller opted out. */
	auto?: AutoDeps;
};

export type TickResult = {
	total: number;
	new_keys: string[];
	notified: number;
	tmux_marked: number;
	backfilled: number;
	reset: boolean;
	digested: boolean;
	/** The item key a build session was started for this tick, if any. */
	auto_started: string | null;
};

export type TickError = { kind: "auth"; message: string } | { kind: "io"; message: string };

const tick_error = (kind: TickError["kind"], message: string): TickError => ({ kind, message });

const KIND_TITLES: Record<InboxItem["kind"], string> = {
	unblocked: "unblocked",
	issue_opened: "issue opened",
	issue_reopened: "issue reopened",
	needs_you: "needs you",
	shipped: "shipped",
	unmapped_repo: "unmapped repo",
};

export const notify_texts = (item: InboxItem): { title: string; body: string } => {
	const repo = item_repo(item);
	const subject =
		item.kind === "unmapped_repo" ? `${item.repo} has ${String(item.open_count)} open issues` : item.task.title;
	return {
		title: `devpad: ${KIND_TITLES[item.kind]}`,
		body: repo === null ? subject : `${subject} (${repo})`,
	};
};

/** Workspaces with live tmux sessions get their aggregate option values. */
const mark_tmux_sessions = (
	items: readonly InboxItem[],
	config: InboxMachineConfig,
	env: DirEnv,
	provider: MachineProvider,
): number => {
	const per_workspace = new Map<string, { total: number; needs_you: number }>();
	for (const item of items) {
		const repo = item_repo(item);
		if (repo === null) continue;
		const resolved = resolve_workspace(repo, config, env, provider.is_dir);
		if (resolved === null) continue;
		const bucket = per_workspace.get(resolved.workspace) ?? { total: 0, needs_you: 0 };
		bucket.total += 1;
		if (item.kind === "needs_you") bucket.needs_you += 1;
		per_workspace.set(resolved.workspace, bucket);
	}
	let marked = 0;
	for (const [workspace, counts] of per_workspace) {
		const session = session_name_for(workspace);
		if (!provider.tmux.has_session(session)) continue;
		provider.tmux.set_option(session, "@devpad_inbox_n", String(counts.total));
		provider.tmux.set_option(session, "@devpad_inbox_needs_you", String(counts.needs_you));
		marked += 1;
	}
	return marked;
};

export type TickOptions = { run_digest: boolean };

export const run_daemon_tick = async (
	deps: DaemonDeps,
	options: TickOptions,
): Promise<Result<TickResult, TickError>> => {
	const state = read_state(deps.state_path, deps.fs);
	// First-ever poll: mark the baseline silently, never a notification burst.
	const baseline = state.last_poll === null;

	const page = await deps.api.list(state.cursor);
	if (!page.ok) {
		if (page.error.status_code === 401) {
			return err(tick_error("auth", "devpad rejected the API key (401) - run `devpad login`"));
		}
		const recorded = write_state_atomic(deps.state_path, { ...state, last_error: page.error.message }, deps.fs);
		const note = recorded.ok ? page.error.message : `${page.error.message} (state write failed: ${recorded.error})`;
		return err(tick_error("io", note));
	}

	const context: StateContext = { config: deps.config, env: deps.env, is_dir: deps.provider.is_dir };
	const now_iso = new Date(deps.provider.now_ms()).toISOString();
	const merged = merge_list(state, page.value, context, now_iso);

	let items = merged.state.items;
	let counts = merged.state.counts;
	let added_keys = merged.added_keys;
	let backfilled = 0;
	let digested = false;

	if (options.run_digest) {
		const digest = await deps.api.digest();
		if (digest.ok) {
			digested = true;
			const backfill = backfill_digest({ ...merged.state, items }, digest.value.unblocked, context);
			items = backfill.state.items;
			counts = backfill.state.counts;
			added_keys = [...added_keys, ...backfill.added_keys];
			backfilled = backfill.added_keys.length;
		} else if (digest.error.status_code === 401) {
			return err(tick_error("auth", "devpad rejected the API key (401) - run `devpad login`"));
		}
		// A digest failure is non-fatal: the poll itself already succeeded.
	}

	const new_keys = baseline ? [] : added_keys;
	const tmux_marked = mark_tmux_sessions(items, deps.config, deps.env, deps.provider);

	let notified = 0;
	for (const key of new_keys) {
		const item = items.find((candidate) => candidate.key === key);
		if (item === undefined) continue;
		const texts = notify_texts(item);
		deps.provider.notify(texts.title, texts.body);
		notified += 1;
	}

	const final_state = { ...merged.state, items, counts, last_poll: now_iso, last_error: null };

	// Auto mode (task 4.3) — runs after the notify pass, over the merged
	// items; its state delta (in-flight item + decision log) rides the same
	// atomic write. Absent deps = the caller opted out entirely.
	let auto_started: string | null = null;
	let final_with_auto: InboxStateFile = final_state;
	if (deps.auto !== undefined) {
		const auto = await run_auto_tick(deps.auto, final_state);
		final_with_auto = auto.state;
		auto_started = auto.started_key;
	}

	const written = write_state_atomic(deps.state_path, final_with_auto, deps.fs);
	if (!written.ok) return err(tick_error("io", written.error));

	return ok({
		total: items.length,
		new_keys,
		notified,
		tmux_marked,
		backfilled,
		reset: page.value.reset,
		digested,
		auto_started,
	});
};

export type LoopStop = { stopped: boolean };

export type LoopOutcome = { kind: "stopped"; reason: "auth" | "signal" } | { kind: "never_stops" };

/**
 * The loop: poll → backoff on errors (doubling up to MAX_BACKOFF_MS) →
 * sleep. Returns only on a clean stop (401 → `auth`, or the stop signal —
 * wired to SIGTERM/SIGINT by the command). 401 is a CLEAN stop by design.
 */
export const run_daemon_loop = async (deps: DaemonDeps, stop: LoopStop): Promise<LoopOutcome> => {
	// −∞: the first tick always backfills from the digest (a freshly started
	// daemon catches up on anything the previous process missed); afterwards
	// the schedule is `digest_interval_ms`.
	let last_digest_at = Number.NEGATIVE_INFINITY;
	let consecutive_errors = 0;
	// `stop.stopped` is flipped by a signal handler mid-await; read it through a call so TS doesn't narrow it.
	const is_stopped = (): boolean => stop.stopped;
	while (!is_stopped()) {
		const now = deps.provider.now_ms();
		const digest_due = now - last_digest_at >= deps.digest_interval_ms;
		const tick = await run_daemon_tick(deps, { run_digest: digest_due });
		if (tick.ok) {
			consecutive_errors = 0;
			if (tick.value.digested) last_digest_at = now;
		} else if (tick.error.kind === "auth") {
			return { kind: "stopped", reason: "auth" };
		} else {
			consecutive_errors += 1;
		}
		if (is_stopped()) return { kind: "stopped", reason: "signal" };
		const backoff = tick.ok ? 0 : Math.min(deps.interval_ms * 2 ** consecutive_errors, MAX_BACKOFF_MS);
		await deps.provider.sleep(deps.interval_ms + backoff);
	}
	return { kind: "stopped", reason: "signal" };
};
