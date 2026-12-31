/**
 * @module @devpad/cli/inbox/state
 *
 * devpad-inbox (task 3.2, AD-15) — the daemon's local state file
 * (`inbox_state_file` from `@devpad/schema/inbox` is the versioned
 * contract; the plugin and the picker read the same file).
 *
 * Merge semantics: a `reset: true` page REPLACES the item list wholesale
 * (the server answered from the full current set); a delta page upserts by
 * the stable item `key`. Current-state kinds (needs-you, unmapped repos and
 * `reviews`) are listed in full on every page, so one missing from a page is
 * resolved and removed. The delta-gated kinds cannot be told apart from
 * "unchanged", so they clear on the next reset or a local dismiss. Never
 * re-notify (de-dupe is the key set).
 *
 * Every write is atomic: temp file + rename.
 */

import { randomUUID } from "node:crypto";
import { err, format_error, ok, try_catch, type Result } from "@f0rbit/corpus";
import {
	INBOX_STATE_VERSION,
	inbox_entries,
	inbox_state_file,
	type InboxEntry,
	type InboxItem,
	type InboxListWire,
	type InboxStateCounts,
	type InboxStateFile,
} from "@devpad/schema/inbox";
import type { FsLike } from "./runtime.js";
import { resolve_workspace, type WorkspaceConfig } from "./workspace.js";
import type { DirEnv } from "./runtime.js";

const dirname_of = (path: string): string => {
	const index = path.lastIndexOf("/");
	return index <= 0 ? "/" : path.slice(0, index);
};

export const empty_state = (): InboxStateFile => ({
	version: INBOX_STATE_VERSION,
	items: [],
	reviews: [],
	cursor: null,
	counts: { total: 0, needs_you: 0, by_repo: {}, by_workspace: {} },
	last_poll: null,
	last_error: null,
	auto: { in_flight: null, recent: [] },
	notify: { windows: {} },
});

const json_of = (raw: string): Result<unknown, string> =>
	try_catch(
		() => {
			const parsed: unknown = JSON.parse(raw);
			return parsed;
		},
		(error: unknown) => `state file is not JSON: ${format_error(error)}`,
	);

export const read_state = (path: string, fs: FsLike): InboxStateFile => {
	const raw = fs.read_text(path);
	if (!raw.ok) return empty_state();
	const parsed = json_of(raw.value);
	if (!parsed.ok) return empty_state();
	const checked = inbox_state_file.safeParse(parsed.value);
	return checked.success ? checked.data : empty_state();
};

/** `owner/name` attribution for the counts map (unmapped repos carry their own). */
export const item_repo = (item: InboxEntry): string | null =>
	item.kind === "unmapped_repo" ? item.repo : (item.project?.repo ?? null);

export type CountContext = { config: WorkspaceConfig; env: DirEnv; is_dir: (path: string) => boolean };

export const is_needs_you = (item: InboxEntry): boolean => item.kind === "needs_you" || item.kind === "review";

export const compute_counts = (items: readonly InboxEntry[], context: CountContext): InboxStateCounts => {
	const counts: InboxStateCounts = { total: items.length, needs_you: 0, by_repo: {}, by_workspace: {} };
	for (const item of items) {
		if (is_needs_you(item)) counts.needs_you += 1;
		const repo = item_repo(item);
		if (repo !== null) counts.by_repo[repo] = (counts.by_repo[repo] ?? 0) + 1;
		const workspace = resolve_workspace(repo ?? "", context.config, context.env, context.is_dir);
		if (workspace !== null)
			counts.by_workspace[workspace.workspace] = (counts.by_workspace[workspace.workspace] ?? 0) + 1;
	}
	return counts;
};

export type StateContext = CountContext;

/** Upsert items by key into a list, returning the newly-introduced keys. */
export const upsert_items = (
	into: readonly InboxItem[],
	incoming: readonly InboxItem[],
): { items: InboxItem[]; added_keys: string[] } => {
	const known = new Set(into.map((item) => item.key));
	const added_keys = incoming.filter((item) => !known.has(item.key)).map((item) => item.key);
	const by_key = new Map(into.map((item) => [item.key, item]));
	for (const item of incoming) by_key.set(item.key, item);
	return { items: [...by_key.values()], added_keys };
};

/** Listed in full on every page, so a missing one has been resolved. */
const CURRENT_STATE_KINDS: ReadonlySet<InboxItem["kind"]> = new Set(["needs_you", "unmapped_repo"]);

/**
 * Apply one `GET /inbox` page to the state. `now_iso` stamps the successful
 * poll and clears any previous `last_error`. A server without reviews sends
 * no `reviews`, which reads as none.
 */
export const merge_list = (
	state: InboxStateFile,
	page: InboxListWire,
	context: StateContext,
	now_iso: string,
): { state: InboxStateFile; added_keys: string[] } => {
	const reviews = page.reviews ?? [];
	const listed = new Set(page.items.map((item) => item.key));
	const base_items = page.reset
		? []
		: state.items.filter((item) => !CURRENT_STATE_KINDS.has(item.kind) || listed.has(item.key));
	const merged = upsert_items(base_items, page.items);
	// An item cached before its sign-off was listed would otherwise show twice.
	const approvals = new Set(reviews.flatMap((review) => (review.task === null ? [] : [review.task.id])));
	const items = merged.items.filter(
		(item) => (item.kind !== "unblocked" && item.kind !== "needs_you") || !approvals.has(item.task.id),
	);
	const known = new Set(state.reviews.map((review) => review.key));
	const new_reviews = reviews.filter((review) => !known.has(review.key)).map((review) => review.key);
	return {
		state: {
			...state,
			version: INBOX_STATE_VERSION,
			items,
			reviews,
			cursor: page.cursor,
			counts: compute_counts(inbox_entries({ items, reviews }), context),
			last_poll: now_iso,
			last_error: null,
		},
		added_keys: [...new_reviews, ...(page.reset ? [] : merged.added_keys)],
	};
};

/**
 * The digest backfill (server gap cover): digest `unblocked` entries that
 * are NOT already in state are added with the same key de-dupe. The cursor
 * is untouched — digest rows carry no event ids.
 */
export const backfill_digest = (
	state: InboxStateFile,
	digest_unblocked: readonly InboxItem[],
	context: StateContext,
): { state: InboxStateFile; added_keys: string[] } => {
	const merged = upsert_items(state.items, digest_unblocked);
	return {
		state: {
			...state,
			items: merged.items,
			counts: compute_counts(inbox_entries({ ...state, items: merged.items }), context),
		},
		added_keys: merged.added_keys,
	};
};

export const remove_item = (state: InboxStateFile, key: string, context: StateContext): InboxStateFile => {
	const items = state.items.filter((item) => item.key !== key);
	const reviews = state.reviews.filter((review) => review.key !== key);
	return { ...state, items, reviews, counts: compute_counts(inbox_entries({ items, reviews }), context) };
};

export const write_state_atomic = (path: string, state: InboxStateFile, fs: FsLike): Result<void, string> => {
	// A fresh install has no state dir yet — create it before the temp write.
	const made = fs.mkdir_p(dirname_of(path));
	if (!made.ok) return err(`state dir create failed: ${made.error.message}`);
	const tmp = `${path}.tmp-${randomUUID()}`;
	const written = fs.write_text(tmp, `${JSON.stringify(state, null, 2)}\n`);
	if (!written.ok) return err(`state write failed: ${written.error.message}`);
	const moved = fs.rename(tmp, path);
	if (!moved.ok) {
		const cleaned = fs.remove(tmp);
		const leftover = cleaned.ok ? "" : ` (temp file ${tmp} left behind)`;
		return err(`state rename failed: ${moved.error.message}${leftover}`);
	}
	return ok(undefined);
};
