/**
 * @module schema/inbox/state-file
 *
 * devpad-inbox (AD-15, task 3.1) — the daemon's local state file
 * (`~/.local/state/devpad/inbox.json`). Written by `devpad inbox daemon`,
 * read by `devpad inbox pick|status` and the opencode plugin published
 * inside `@devpad/cli` — the versioned Zod schema in `@devpad/schema` is
 * the single contract, so the plugin bundles this instead of a mirrored
 * shape (AD-17).
 */

import { z } from "zod";
import { inbox_item, inbox_item_review, inbox_list_wire, type InboxEntry } from "./wire.js";

export const INBOX_STATE_VERSION = 1;

/* ─── auto mode (task 4.3, AD-16) ─────────────────────────────────── */

/** The decision ring is bounded so a chatty daemon cannot grow the file. */
export const INBOX_AUTO_RECENT_LIMIT = 20;

export const INBOX_AUTO_DECISIONS = ["eligible", "started", "skipped", "released"] as const;

export const inbox_auto_decision = z.object({
	ts: z.string().min(1),
	key: z.string().min(1),
	decision: z.enum(INBOX_AUTO_DECISIONS),
	reason: z.string().min(1),
});
export type InboxAutoDecision = z.infer<typeof inbox_auto_decision>;

/**
 * The machine's auto-mode bookkeeping, additive over state version 1 (old
 * files without the key parse via the `.default` below; old readers strip
 * it silently). At most ONE in-flight item per machine (AD-16).
 */
export const inbox_auto_state = z.object({
	// The item this machine claimed and started a build session for —
	// `claimed_at` is when the claim was WON. `null` = nothing in flight.
	in_flight: z.object({ key: z.string().min(1), task_id: z.string().min(1), claimed_at: z.string().min(1) }).nullable(),
	// The last `INBOX_AUTO_RECENT_LIMIT` decisions (eligible or not, and
	// why) so `status` can show why items did or did not start.
	recent: z.array(inbox_auto_decision).max(INBOX_AUTO_RECENT_LIMIT),
});
export type InboxAutoState = z.infer<typeof inbox_auto_state>;

export const inbox_state_counts = z.object({
	total: z.number().int().nonnegative(),
	needs_you: z.number().int().nonnegative(),
	// `owner/name → count` for every repo with at least one item.
	by_repo: z.record(z.string(), z.number().int().nonnegative()),
	// workspace (repo root directory) → count, as configured by
	// `inbox_machine_config.repo_roots`.
	by_workspace: z.record(z.string(), z.number().int().nonnegative()),
});
export type InboxStateCounts = z.infer<typeof inbox_state_counts>;

/* ─── notification cap (AD-26, M5, task 6.5) ──────────────────────── */

/**
 * One repo's rolling notification window: the ISO timestamps of the
 * per-item desktop notifications sent within the current hour, plus when
 * (if ever) the coalesced summary fired. Pruned and reset by the daemon.
 */
export const inbox_notify_window = z.object({
	sent: z.array(z.string()),
	summarized_at: z.string().nullable(),
});
export type InboxNotifyWindow = z.infer<typeof inbox_notify_window>;

export const inbox_notify_state = z.object({
	// `owner/name → window`. Repos without an active window are absent.
	windows: z.record(z.string(), inbox_notify_window),
});
export type InboxNotifyState = z.infer<typeof inbox_notify_state>;

export const inbox_state_file = z.object({
	version: z.literal(INBOX_STATE_VERSION),
	// The last `GET /inbox` answer, exactly as served (items in the wire
	// shape, dismissal keys untouched).
	items: z.array(inbox_item),
	// Kept apart from `items` so an older reader (a still-running plugin)
	// strips the key instead of rejecting the whole file.
	reviews: z.array(inbox_item_review).default([]),
	cursor: inbox_list_wire.shape.cursor,
	counts: inbox_state_counts,
	// ISO timestamps of the last successful poll and, when the last poll
	// failed, its error summary. `last_poll: null` = never polled.
	last_poll: z.string().nullable(),
	last_error: z.string().nullable(),
	// Auto-mode bookkeeping (task 4.3) — defaulted so pre-4.3 state files
	// (and readers) stay valid; version stays 1 because the change is
	// purely additive.
	auto: inbox_auto_state.default({ in_flight: null, recent: [] }),
	// AD-26 (M5, task 6.5) — the daemon's rolling per-repo notification
	// windows (desktop notifications only; inbox items, `status` and the
	// plugin are unaffected). Additive like `auto`, so the version stays 1.
	notify: inbox_notify_state.default({ windows: {} }),
});
export type InboxStateFile = z.infer<typeof inbox_state_file>;

export const inbox_entries = (state: Pick<InboxStateFile, "items" | "reviews">): InboxEntry[] => [
	...state.reviews,
	...state.items,
];
