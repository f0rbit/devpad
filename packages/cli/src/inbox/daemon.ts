/**
 * @module @devpad/cli/inbox/daemon
 *
 * devpad-inbox (task 3.2, AD-15) — the AD-15 loop. One network poller per
 * machine: each tick makes ONE `client.inbox.list(cursor)` call, merges the
 * answer into the state file (atomic temp+rename), marks matching LIVE tmux
 * sessions with `@devpad_inbox_n` / `@devpad_inbox_needs_you`, and notifies
 * once per NEW item key, capped per repo per rolling hour by the machine
 * config's `notify.per_repo_hourly` (AD-26) - beyond the cap the per-item
 * notifications are suppressed into ONE coalesced summary per repo per hour. Everything machine-side (tmux, notifications,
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
import {
	inbox_entries,
	printable,
	type InboxDigestWire,
	type InboxEntry,
	type InboxListWire,
	type InboxMachineConfig,
	type InboxNotifyState,
	type InboxNotifyWindow,
	type InboxReviewKind,
	type InboxStateFile,
} from "@devpad/schema/inbox";
import type { DirEnv, FsLike } from "./runtime.js";
import { read_state, backfill_digest, merge_list, write_state_atomic, type StateContext } from "./state.js";
import { is_needs_you, item_repo } from "./state.js";
import { session_name_for, resolve_workspace } from "./workspace.js";
import { run_auto_tick, type AutoDeps } from "./auto.js";
import type { MachineProvider } from "./provider.js";

export const POLL_INTERVAL_MS = 60_000;
export const MAX_BACKOFF_MS = 10 * 60_000;
export const DIGEST_INTERVAL_MS = 30 * 60_000;
/** The rolling notification window (AD-26). */
export const NOTIFY_HOUR_MS = 3_600_000;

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
	/** Per-item notifications suppressed by the per-repo hourly cap (AD-26). */
	suppressed: number;
	/** Coalesced summary notifications sent this tick (AD-26). */
	coalesced: number;
	tmux_marked: number;
	backfilled: number;
	reset: boolean;
	digested: boolean;
	/** The item key a build session was started for this tick, if any. */
	auto_started: string | null;
};

export type TickError = { kind: "auth"; message: string } | { kind: "io"; message: string };

const tick_error = (kind: TickError["kind"], message: string): TickError => ({ kind, message });

const REVIEW_TITLES: Partial<Record<string, string>> = {
	pipeline_gate: "deploy approval",
	signoff: "sign-off",
	annotation: "blocking comment",
	scan_diff: "scan review",
} satisfies Record<InboxReviewKind, string>;

const KIND_TITLES: Record<InboxEntry["kind"], string> = {
	review: "waiting on you",
	unblocked: "unblocked",
	issue_opened: "issue opened",
	issue_reopened: "issue reopened",
	needs_you: "needs you",
	shipped: "shipped",
	unmapped_repo: "unmapped repo",
};

const subject_of = (item: InboxEntry): string => {
	if (item.kind === "unmapped_repo") return `${item.repo} has ${String(item.open_count)} open issues`;
	return printable(item.kind === "review" ? item.title : item.task.title);
};

export const notify_texts = (item: InboxEntry): { title: string; body: string } => {
	const repo = item_repo(item);
	const kind = (item.kind === "review" ? REVIEW_TITLES[item.review] : undefined) ?? KIND_TITLES[item.kind];
	const subject = subject_of(item);
	return {
		title: `devpad: ${kind}`,
		body: repo === null ? subject : `${subject} (${repo})`,
	};
};

/* ─── notification cap (AD-26, M5, task 6.5) ──────────────────────── */

const summary_texts = (repo: string, count: number): { title: string; body: string } => ({
	title: "devpad: more new issues",
	body: `${String(count)} more new issues in ${repo}`,
});

export type NotifyOutcome = {
	notifications: Array<{ title: string; body: string }>;
	notified: number;
	suppressed: number;
	coalesced: number;
	/** The updated per-repo windows for the state file. */
	notify: InboxNotifyState;
};

/**
 * Applies the machine config's per-repo hourly cap to the tick's NEW items.
 * Items are grouped by `item_repo`; each repo notifies at most
 * `cap.per_repo_hourly` per-item notifications per rolling hour, tracked in
 * the state file. Beyond the cap the per-item notifications are suppressed
 * and ONE coalesced "N more new issues in <repo>" summary is sent per
 * rolling hour. Inbox items, `status` and the plugin are unaffected.
 * Pure: the caller sends the returned notifications and persists `notify`.
 */
export const apply_notify_cap = (
	keys: readonly string[],
	items: readonly InboxEntry[],
	notify: InboxNotifyState | undefined,
	cap: number,
	now_ms: number,
): NotifyOutcome => {
	const cutoff = now_ms - NOTIFY_HOUR_MS;
	const windows: Record<string, InboxNotifyWindow> = {};
	for (const [repo, window] of Object.entries(notify?.windows ?? {})) {
		const sent = window.sent.filter((ts) => Date.parse(ts) > cutoff);
		const summarized_at =
			window.summarized_at !== null && Date.parse(window.summarized_at) > cutoff ? window.summarized_at : null;
		if (sent.length > 0 || summarized_at !== null) windows[repo] = { sent, summarized_at };
	}

	const by_repo = new Map<string, InboxEntry[]>();
	const repo_less: InboxEntry[] = [];
	for (const key of keys) {
		const item = items.find((candidate) => candidate.key === key);
		if (item === undefined) continue;
		const repo = item_repo(item);
		if (repo === null) repo_less.push(item);
		else by_repo.set(repo, [...(by_repo.get(repo) ?? []), item]);
	}

	const now_iso = new Date(now_ms).toISOString();
	const notifications: Array<{ title: string; body: string }> = [];
	let notified = 0;
	let suppressed = 0;
	let coalesced = 0;
	const emit = (item: InboxEntry): void => {
		notifications.push(notify_texts(item));
		notified += 1;
	};

	// An item with no repo cannot be capped per repo - it notifies as before.
	for (const item of repo_less) emit(item);

	for (const [repo, repo_items] of by_repo) {
		const window = windows[repo] ?? { sent: [], summarized_at: null };
		let sent = [...window.sent];
		let summarized_at = window.summarized_at;
		const held_back: InboxEntry[] = [];
		for (const item of repo_items) {
			if (sent.length < cap) {
				emit(item);
				sent = [...sent, now_iso];
			} else {
				held_back.push(item);
			}
		}
		if (held_back.length > 0) {
			suppressed += held_back.length;
			// ONE coalesced summary per rolling hour, even if later ticks
			// within the same window suppress more items.
			if (summarized_at === null) {
				notifications.push(summary_texts(repo, held_back.length));
				coalesced += 1;
				summarized_at = now_iso;
			}
		}
		if (sent.length > 0 || summarized_at !== null) windows[repo] = { sent, summarized_at };
	}

	return { notifications, notified, suppressed, coalesced, notify: { windows } };
};

/**
 * Workspaces with live tmux sessions get their aggregate option values. A
 * workspace that had items last tick and has none now is reset to zero.
 */
const mark_tmux_sessions = (
	items: readonly InboxEntry[],
	previous: readonly InboxEntry[],
	config: InboxMachineConfig,
	env: DirEnv,
	provider: MachineProvider,
): number => {
	const per_workspace = new Map<string, { total: number; needs_you: number }>();
	const workspace_of = (item: InboxEntry): string | null => {
		const repo = item_repo(item);
		return repo === null ? null : (resolve_workspace(repo, config, env, provider.is_dir)?.workspace ?? null);
	};
	for (const item of previous) {
		const workspace = workspace_of(item);
		if (workspace !== null) per_workspace.set(workspace, { total: 0, needs_you: 0 });
	}
	for (const item of items) {
		const workspace = workspace_of(item);
		if (workspace === null) continue;
		const bucket = per_workspace.get(workspace) ?? { total: 0, needs_you: 0 };
		bucket.total += 1;
		if (is_needs_you(item)) bucket.needs_you += 1;
		per_workspace.set(workspace, bucket);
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
	const entries = inbox_entries({ ...merged.state, items });
	const tmux_marked = mark_tmux_sessions(entries, inbox_entries(state), deps.config, deps.env, deps.provider);

	let notified = 0;
	let suppressed = 0;
	let coalesced = 0;
	let notify_state: InboxNotifyState = merged.state.notify;
	if (new_keys.length > 0) {
		const capped = apply_notify_cap(
			new_keys,
			entries,
			merged.state.notify,
			deps.config.notify.per_repo_hourly,
			deps.provider.now_ms(),
		);
		for (const notification of capped.notifications) deps.provider.notify(notification.title, notification.body);
		notified = capped.notified;
		suppressed = capped.suppressed;
		coalesced = capped.coalesced;
		notify_state = capped.notify;
	} else {
		// Still prune expired windows so the state file cannot grow stale.
		notify_state = apply_notify_cap(
			[],
			entries,
			merged.state.notify,
			deps.config.notify.per_repo_hourly,
			deps.provider.now_ms(),
		).notify;
	}

	const final_state = {
		...merged.state,
		items,
		counts,
		last_poll: now_iso,
		last_error: null,
		notify: notify_state,
	};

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
		total: entries.length,
		new_keys,
		notified,
		suppressed,
		coalesced,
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
