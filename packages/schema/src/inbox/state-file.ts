/**
 * @module schema/inbox/state-file
 *
 * devpad-inbox (AD-15, task 3.1) — the daemon's local state file
 * (`~/.local/state/devpad/inbox.json`). Written by `devpad inbox daemon`,
 * read by `devpad inbox pick|status` and the published
 * `@devpad/opencode-inbox` plugin — the versioned Zod schema in
 * `@devpad/schema` is the single contract, so the plugin bundles this
 * instead of a mirrored shape (AD-17).
 */

import { z } from "zod";
import { inbox_item, inbox_list_wire } from "./wire.js";

export const INBOX_STATE_VERSION = 1;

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

export const inbox_state_file = z.object({
	version: z.literal(INBOX_STATE_VERSION),
	// The last `GET /inbox` answer, exactly as served (items in the wire
	// shape, dismissal keys untouched).
	items: z.array(inbox_item),
	cursor: inbox_list_wire.shape.cursor,
	counts: inbox_state_counts,
	// ISO timestamps of the last successful poll and, when the last poll
	// failed, its error summary. `last_poll: null` = never polled.
	last_poll: z.string().nullable(),
	last_error: z.string().nullable(),
});
export type InboxStateFile = z.infer<typeof inbox_state_file>;
