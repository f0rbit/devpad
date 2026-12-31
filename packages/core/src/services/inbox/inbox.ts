/**
 * @module services/inbox
 *
 * devpad-inbox (AD-11, task 3.1) — the per-user inbox: what changed for ME.
 * Everything is computed from CURRENT state, filtered to subjects whose
 * `task_event` id is above the caller's cursor, restricted to the user's
 * own tasks via an owned-set SUBQUERY (never a literal id list — database skill
 * D1 rule). Dismissals live server-side in `inbox_dismissal`, keyed by the
 * stable `<kind>:<subject id>` item key.
 *
 * Statement budget (proven by `__tests__/inbox.test.ts`): `inbox()` runs
 * exactly TWO statements — one UNION ALL over the branch SELECTs
 * (unblocked, mirrored-issue events, needs-you, unmapped repos) and one
 * `MIN/MAX` read of `task_event` for the retained-minimum reset check and
 * the response's high-water cursor. `digest()` runs ONE statement;
 * `dismiss()` one idempotent INSERT. Asking for reviews adds the review
 * queue's own queries (four, three for a non-operator): at most six for
 * `inbox()` and five for `digest()`. That is above the plan's four on
 * purpose, so the queue's visibility rules exist once, in `docs/reviews`.
 * No `inArray` anywhere, so nothing is chunked and the count is constant
 * regardless of data size.
 *
 * Cursor semantics: an item appears when its SUBJECT has an event above
 * the cursor AND current state still says the item is relevant. The cursor
 * is the table's high-water mark (read before the item query), never "max
 * matched event". Two things keep unresolved state from being lost: the
 * resolving transition (the last blocker completing) is itself a new event,
 * and the cursor-free current-state branches (needs-you, unmapped repos,
 * and the digest's full unblocked set) re-list every poll. Known gap: a
 * task unblocked only by its LAST CHILD completing, or by `start_time`
 * passing, has no new blocker event — the digest is its backstop.
 * `reset: true` (no cursor, or cursor below the retained minimum
 * because retention pruned underneath it) answers from the full current
 * set and hands back the high-water cursor to store.
 */

import { err, ok, try_catch, try_catch_async, type Result } from "@f0rbit/corpus";
import {
	resolve_autonomy,
	type InboxDigestEntry,
	type InboxItem,
	type InboxItemReview,
	type InboxItemUnblocked,
	type InboxItemUnmappedRepo,
} from "@devpad/schema/inbox";
import { issue_labels } from "@devpad/schema/validation";
import { inbox_dismissal } from "@devpad/schema/database/schema";
import type { Database } from "@devpad/schema/database/types";
import { error_message_with_causes } from "../../utils/error-message.js";
import { waiting_reviews, type Waiting } from "../docs/reviews.js";
import type { Operators } from "../pipelines/operators.js";
import { type ServiceError } from "../errors.js";
import { open_human_task } from "../graph/human-tasks.js";
import { live_or_no_project } from "../graph/live-project.js";
import { project_path } from "../project-path.js";
import { sql, type SQL } from "drizzle-orm";

export const INBOX_STALE_DAYS = 7;

// Fold kinds never appear as stale work — milestones/goals are structure,
// and approval/human tasks are the needs-you queue's domain already.
const STALE_KIND_EXCLUSION = "t.kind NOT IN ('approval', 'human', 'milestone', 'goal')";

const UNIT_SEPARATOR = String.fromCharCode(31);

type DeltaRow = {
	item_kind: string;
	item_key: string;
	task_id: string | null;
	task_title: string | null;
	project_id: string | null;
	project_slug: string | null;
	repo: string | null;
	issue_number: number | null;
	issue_url: string | null;
	labels: string | null;
	tags: string | null;
	open_count: number | null;
	changed_at: string;
};

export type InboxList = { items: InboxItem[]; cursor: number | null; reset: boolean; reviews?: InboxItemReview[] };

/** `review_operators` asks for the review queue too; it decides who sees deploy approvals. */
export type InboxOptions = { review_operators?: Operators };

type NeedsYouItem = Extract<InboxItem, { kind: "needs_you" }>;

export type InboxDigest = {
	unblocked: InboxItemUnblocked[];
	needs_you: NeedsYouItem[];
	unreleased: InboxDigestEntry[];
	stale: InboxDigestEntry[];
	unmapped_repos: InboxItemUnmappedRepo[];
	reviews?: InboxItemReview[];
};

/* ─── shared SQL fragments ─────────────────────────────────────────── */

const repo_of_project: SQL = sql`(SELECT s.repo FROM github_repo_sync s WHERE s.project_id = t.project_id AND s.removed_at IS NULL LIMIT 1)`;

const tags_of_task: SQL = sql`(SELECT GROUP_CONCAT(tg.title, char(31)) FROM task_tag tt JOIN tag tg ON tg.id = tt.tag_id WHERE tt.task_id = t.id AND tt.added_via = 'user')`;

const not_dismissed = (user_id: string, item_key: SQL): SQL =>
	sql`NOT EXISTS (SELECT 1 FROM inbox_dismissal d WHERE d.user_id = ${user_id} AND d.item_key = ${item_key})`;

// The completed-event bound: above the caller's cursor on a delta, all
// history on a reset (no cursor → the full current set). `event_alias` is
// always a literal we wrote ourselves; the cursor is validated to a
// non-negative integer before reaching here.
const event_bound = (event_alias: string, cursor: number | null): SQL =>
	cursor === null ? sql`1 = 1` : sql`${sql.raw(`${event_alias}.id`)} > ${cursor}`;

const unblocked_branch = (user_id: string, now: string, cursor: number | null): SQL => sql`
	SELECT 'unblocked' AS item_kind,
	       'unblocked:' || t.id AS item_key,
	       t.id AS task_id,
	       t.title AS task_title,
	       t.project_id AS project_id,
	       p.project_id AS project_slug,
	       ${repo_of_project} AS repo,
	       NULL AS issue_number,
	       NULL AS issue_url,
	       NULL AS labels,
	       ${tags_of_task} AS tags,
	       NULL AS open_count,
	       MAX(ev.occurred_at) AS changed_at
	FROM task t
	JOIN task_link tl ON tl.dst_id = t.id AND tl.kind = 'blocks' AND tl.deleted = 0
	JOIN task src ON src.id = tl.src_id AND src.deleted = 0 AND src.progress = 'COMPLETED'
	JOIN task_event ev ON ev.subject_id = src.id AND ev.kind = 'task.completed' AND (${event_bound("ev", cursor)})
	LEFT JOIN project p ON p.id = t.project_id
	WHERE t.owner_id = ${user_id} AND t.deleted = 0 AND t.progress != 'COMPLETED'
	  AND (t.start_time IS NULL OR t.start_time <= ${now})
	  AND ${live_or_no_project("p")}
	  AND NOT EXISTS (
	    SELECT 1 FROM task c WHERE c.parent_id = t.id AND c.deleted = 0 AND c.progress != 'COMPLETED'
	  )
	  AND NOT EXISTS (
	    SELECT 1 FROM task_link b JOIN task bs ON bs.id = b.src_id
	    WHERE b.dst_id = t.id AND b.kind = 'blocks' AND b.deleted = 0
	      AND bs.deleted = 0 AND bs.progress != 'COMPLETED'
	  )
	  AND ${not_dismissed(user_id, sql.raw(`'unblocked:' || t.id`))}
	GROUP BY t.id
`;

const mirror_branch = (user_id: string, cursor: number | null): SQL => {
	const kind_key = sql.raw(`CASE ev.kind
			WHEN 'task.completed' THEN 'shipped:' || t.id
			WHEN 'task.reopened' THEN 'issue_reopened:' || t.id
			ELSE 'issue_opened:' || t.id END`);
	return sql`
	SELECT CASE ev.kind
	         WHEN 'task.completed' THEN 'shipped'
	         WHEN 'task.reopened' THEN 'issue_reopened'
	         ELSE 'issue_opened' END AS item_kind,
	       ${kind_key} AS item_key,
	       t.id AS task_id,
	       t.title AS task_title,
	       t.project_id AS project_id,
	       p.project_id AS project_slug,
	       ti.repo,
	       ti.number AS issue_number,
	       ti.url AS issue_url,
	       ti.labels AS labels,
	       ${tags_of_task} AS tags,
	       NULL AS open_count,
	       ev.occurred_at AS changed_at
	FROM task_event ev
	JOIN task t ON t.id = ev.subject_id AND t.deleted = 0 AND t.owner_id = ${user_id}
	LEFT JOIN project p ON p.id = t.project_id
	JOIN task_issue ti ON ti.task_id = t.id
	WHERE (${event_bound("ev", cursor)})
	  AND ${live_or_no_project("p")}
	  AND (
	    ((ev.kind = 'task.created' OR ev.kind = 'task.reopened') AND ev.actor = 'github'
	       AND ti.detached_at IS NULL AND ti.state = 'open' AND t.progress != 'COMPLETED')
	    OR (ev.kind = 'task.completed' AND ti.complete_on = 'released'
	       AND ti.state = 'closed' AND t.progress = 'COMPLETED')
	  )
	  AND ${not_dismissed(user_id, kind_key)}
`;
};

const needs_you_branch = (user_id: string): SQL => sql`
	SELECT 'needs_you' AS item_kind,
	       'needs_you:' || t.id AS item_key,
	       t.id AS task_id,
	       t.title AS task_title,
	       t.project_id AS project_id,
	       p.project_id AS project_slug,
	       ${repo_of_project} AS repo,
	       NULL AS issue_number,
	       NULL AS issue_url,
	       NULL AS labels,
	       ${tags_of_task} AS tags,
	       NULL AS open_count,
	       t.updated_at AS changed_at
	FROM task t
	LEFT JOIN project p ON p.id = t.project_id
	WHERE ${open_human_task("t", user_id)}
	  AND ${live_or_no_project("p")}
	  AND ${not_dismissed(user_id, sql.raw(`'needs_you:' || t.id`))}
`;

const unmapped_branch = (user_id: string): SQL => sql`
	SELECT 'unmapped_repo' AS item_kind,
	       'unmapped_repo:' || s.repo_id AS item_key,
	       NULL AS task_id,
	       NULL AS task_title,
	       NULL AS project_id,
	       NULL AS project_slug,
	       s.repo,
	       NULL AS issue_number,
	       NULL AS issue_url,
	       NULL AS labels,
	       NULL AS tags,
	       s.open_count AS open_count,
	       COALESCE(s.last_reconciled_at, s.created_at) AS changed_at
	FROM github_repo_sync s
	JOIN github_installation i ON i.installation_id = s.installation_id
	WHERE i.user_id = ${user_id} AND i.claimed_at IS NOT NULL
	  AND i.deleted_at IS NULL AND i.suspended_at IS NULL
	  AND s.project_id IS NULL AND s.removed_at IS NULL
	  AND s.open_count IS NOT NULL AND s.open_count > 0
	  AND ${not_dismissed(user_id, sql.raw(`'unmapped_repo:' || s.repo_id`))}
`;

const unreleased_branch = (user_id: string): SQL => sql`
	SELECT 'unreleased' AS item_kind,
	       'unreleased:' || t.id AS item_key,
	       t.id AS task_id,
	       t.title AS task_title,
	       t.project_id AS project_id,
	       p.project_id AS project_slug,
	       ti.repo,
	       NULL AS issue_number,
	       NULL AS issue_url,
	       NULL AS labels,
	       ${tags_of_task} AS tags,
	       NULL AS open_count,
	       COALESCE(ti.closed_at, ti.gh_updated_at, t.updated_at) AS changed_at
	FROM task t
	LEFT JOIN project p ON p.id = t.project_id
	JOIN task_issue ti ON ti.task_id = t.id
	WHERE t.owner_id = ${user_id} AND t.deleted = 0 AND t.progress != 'COMPLETED'
	  AND ti.detached_at IS NULL AND ti.complete_on = 'released' AND ti.state = 'closed'
	  AND ${live_or_no_project("p")}
	  AND ${not_dismissed(user_id, sql.raw(`'unreleased:' || t.id`))}
`;

const stale_branch = (user_id: string, cutoff: string): SQL => sql`
	SELECT 'stale' AS item_kind,
	       'stale:' || t.id AS item_key,
	       t.id AS task_id,
	       t.title AS task_title,
	       t.project_id AS project_id,
	       p.project_id AS project_slug,
	       ${repo_of_project} AS repo,
	       NULL AS issue_number,
	       NULL AS issue_url,
	       NULL AS labels,
	       ${tags_of_task} AS tags,
	       NULL AS open_count,
	       t.updated_at AS changed_at
	FROM task t
	LEFT JOIN project p ON p.id = t.project_id
	WHERE t.owner_id = ${user_id} AND t.deleted = 0 AND t.progress != 'COMPLETED'
	  AND ${sql.raw(STALE_KIND_EXCLUSION)}
	  AND t.claimed_by IS NULL
	  AND t.created_at < ${cutoff}
	  AND ${live_or_no_project("p")}
	  AND NOT EXISTS (
	    SELECT 1 FROM task_event ev WHERE ev.subject_id = t.id AND ev.occurred_at >= ${cutoff}
	  )
	  AND ${not_dismissed(user_id, sql.raw(`'stale:' || t.id`))}
`;

/** Dismissed review keys, read in the same statement; reviews themselves come from the review queue. */
const dismissed_reviews_branch = (user_id: string): SQL => sql`
	SELECT 'dismissed_review', d.item_key, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ''
	FROM inbox_dismissal d
	WHERE d.user_id = ${user_id} AND d.item_key >= 'review:' AND d.item_key < 'review;'
`;

// D1 refuses a compound SELECT of more than five terms and the digest already has five, so they are nested.
const with_dismissed = (query: SQL, user_id: string, options: InboxOptions): SQL =>
	options.review_operators === undefined
		? query
		: sql`SELECT * FROM (${query}) UNION ALL ${dismissed_reviews_branch(user_id)}`;

/* ─── reviews ──────────────────────────────────────────────────────── */

const review_key = ({ item, subject }: Waiting): string => `review:${item.kind}:${subject}`;

const review_of = (entry: Waiting): InboxItemReview => ({
	kind: "review",
	review: entry.item.kind,
	key: review_key(entry),
	title: entry.label,
	project: entry.project,
	task: entry.task,
	path: entry.item.path,
	autonomy: "notify",
	changed_at: to_iso(entry.item.created_at),
});

type Reviews = {
	/** Undefined when not asked for, so the response keeps its old shape. */
	reviews?: InboxItemReview[];
	/** Drops the task twin of a sign-off's approval task, dismissed or not. */
	listed_once: (item: InboxItem) => boolean;
};

const reviews_for = async (
	db: Database,
	user_id: string,
	rows: readonly DeltaRow[],
	options: InboxOptions,
): Promise<Reviews> => {
	if (options.review_operators === undefined) return { listed_once: () => true };
	const waiting = await waiting_reviews(db, user_id, options.review_operators);
	const dismissed = new Set(rows.filter((row) => row.item_kind === "dismissed_review").map((row) => row.item_key));
	const approvals = new Set(waiting.flatMap((entry) => (entry.task === null ? [] : [entry.task.id])));
	return {
		reviews: waiting
			.filter((entry) => !dismissed.has(review_key(entry)))
			.map(review_of)
			.toSorted(by_changed_desc),
		listed_once: (item) => (item.kind !== "unblocked" && item.kind !== "needs_you") || !approvals.has(item.task.id),
	};
};

const reviews_field = ({ reviews }: Reviews): { reviews?: InboxItemReview[] } =>
	reviews === undefined ? {} : { reviews };

/* ─── helpers ──────────────────────────────────────────────────────── */

// SQLite's `CURRENT_TIMESTAMP` writes `YYYY-MM-DD HH:MM:SS` (UTC) while the
// service layer stamps ISO — normalise before consumers see `changed_at`
// (task-graph skill, timestamp-format gotcha: `' '` sorts below `'T'`).
const to_iso = (raw: string): string =>
	/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw) ? `${raw.replace(" ", "T")}Z` : raw;

const sqlite_utc_cutoff = (days: number): string =>
	new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().slice(0, 19).replace("T", " ");

const labels_of = (raw: string | null): string[] => {
	if (raw === null) return [];
	const parsed = try_catch(
		() => JSON.parse(raw) as unknown,
		() => null,
	);
	const checked = parsed.ok ? issue_labels.safeParse(parsed.value) : { success: false as const };
	return checked.success ? checked.data : [];
};

const tags_of = (raw: string | null): string[] => (raw === null ? [] : raw.split(UNIT_SEPARATOR));

const task_url_of = (slug: string | null, task_id: string): string =>
	slug === null ? `/todo/${task_id}` : project_path(slug, `/work?node=${task_id}`);

const project_ref_of = (row: DeltaRow): { id: string; slug: string; repo: string | null } | null =>
	row.project_id === null || row.project_slug === null
		? null
		: { id: row.project_id, slug: row.project_slug, repo: row.repo };

const task_ref_of = (row: DeltaRow): { id: string; title: string; url: string } | null =>
	row.task_id === null || row.task_title === null
		? null
		: { id: row.task_id, title: row.task_title, url: task_url_of(row.project_slug, row.task_id) };

const item_of = (row: DeltaRow): InboxItem | null => {
	const changed_at = to_iso(row.changed_at);
	const autonomy = resolve_autonomy(labels_of(row.labels), tags_of(row.tags));

	if (row.item_kind === "unmapped_repo") {
		if (row.repo === null) return null;
		return {
			kind: "unmapped_repo",
			key: row.item_key,
			project: null,
			task: null,
			autonomy,
			changed_at,
			repo: row.repo,
			open_count: row.open_count ?? 0,
		};
	}

	const task = task_ref_of(row);
	if (task === null) return null;
	const base = { key: row.item_key, project: project_ref_of(row), task, autonomy, changed_at };

	switch (row.item_kind) {
		case "unblocked":
			return { kind: "unblocked", ...base };
		case "needs_you":
			return { kind: "needs_you", ...base };
		case "issue_opened":
		case "issue_reopened":
		case "shipped": {
			if (row.repo === null || row.issue_number === null || row.issue_url === null) return null;
			return {
				kind: row.item_kind,
				...base,
				issue: { type: "issue" as const, repo: row.repo, number: row.issue_number },
				issue_url: row.issue_url,
			};
		}
		default:
			return null;
	}
};

// A task whose issue was reopened inside the delta also carries its
// `task.created` event — the reopened state is the newer truth, so the
// opened item for the same task is dropped.
const dedupe = (items: InboxItem[]): InboxItem[] => {
	const by_key = new Map<string, InboxItem>();
	for (const item of items) by_key.set(item.key, item);
	for (const [key, item] of by_key) {
		if (item.kind === "issue_opened" && by_key.has(`issue_reopened:${item.task.id}`)) {
			by_key.delete(key);
		}
	}
	return [...by_key.values()];
};

const by_changed_desc = (a: { changed_at: string }, b: { changed_at: string }): number =>
	b.changed_at.localeCompare(a.changed_at);

/* ─── public surface ───────────────────────────────────────────────── */

/**
 * The user's inbox page. Two statements: the branch UNION above, plus a
 * `MIN/MAX` read for the retained-minimum reset check and the high-water
 * cursor. `cursor` must be a non-negative integer when given.
 */
export async function inbox(
	db: Database,
	user_id: string,
	cursor?: number | null,
	options: InboxOptions = {},
): Promise<Result<InboxList, ServiceError>> {
	const given = cursor ?? null;
	if (given !== null && (!Number.isInteger(given) || given < 0)) {
		return err({
			kind: "validation",
			message: "cursor must be a non-negative integer",
			errors: {},
		} satisfies ServiceError);
	}
	const now = new Date().toISOString();

	// Bounds are read BEFORE the item query: an event landing between the
	// two statements is above the returned cursor, so the next poll still
	// sees it (at-least-once). Reading them after would skip it forever.
	const bounds = await db.all<{ min_event_id: number | null; max_event_id: number | null }>(
		sql`SELECT MIN(id) AS min_event_id, MAX(id) AS max_event_id FROM task_event`,
	);
	const branches = sql`
		${unblocked_branch(user_id, now, given)}
		UNION ALL
		${mirror_branch(user_id, given)}
		UNION ALL
		${needs_you_branch(user_id)}
		UNION ALL
		${unmapped_branch(user_id)}
	`;
	const rows = await db.all<DeltaRow>(with_dismissed(branches, user_id, options));
	const reviews = await reviews_for(db, user_id, rows, options);
	const bounds_row = bounds.length === 0 ? null : bounds[0];
	const min_event_id = bounds_row?.min_event_id ?? null;
	const max_event_id = bounds_row?.max_event_id ?? null;

	const reset = given === null || max_event_id === null || (min_event_id !== null && given < min_event_id);
	// When `reset` is false the table is non-empty and `max_event_id` is a
	// number — the cursor only ever moves forward.
	const next_cursor = reset ? max_event_id : Math.max(max_event_id, given);

	const items = dedupe(rows.map(item_of).filter((item): item is InboxItem => item !== null)).filter(
		reviews.listed_once,
	);
	items.sort(by_changed_desc);
	return ok({ items, cursor: next_cursor, reset, ...reviews_field(reviews) });
}

/**
 * Dismiss an item key, idempotently — a repeat is a no-op upsert, and the
 * caller always gets the same answer.
 */
export async function dismiss(
	db: Database,
	user_id: string,
	item_key: string,
): Promise<Result<{ ok: true; key: string }, ServiceError>> {
	const written = await try_catch_async(
		() => db.insert(inbox_dismissal).values({ user_id, item_key }).onConflictDoNothing(),
		(e: unknown) =>
			({
				kind: "store_error",
				operation: "inbox_dismiss",
				message: error_message_with_causes(e),
			}) satisfies ServiceError,
	);
	if (!written.ok) return written;
	return ok({ ok: true, key: item_key });
}

/**
 * The digest groups (task 3.1): unblocked, needs-you, merged-but-unreleased,
 * stale (7+ days open, no claim, no task event in the window) and unmapped
 * repos — one statement, dismissed keys excluded, unmapped repos listed and
 * never created.
 */
export async function digest(
	db: Database,
	user_id: string,
	options: InboxOptions = {},
): Promise<Result<InboxDigest, ServiceError>> {
	const now = new Date().toISOString();
	const cutoff = sqlite_utc_cutoff(INBOX_STALE_DAYS);

	const branches = sql`
		${unblocked_branch(user_id, now, null)}
		UNION ALL
		${needs_you_branch(user_id)}
		UNION ALL
		${unreleased_branch(user_id)}
		UNION ALL
		${stale_branch(user_id, cutoff)}
		UNION ALL
		${unmapped_branch(user_id)}
	`;
	const rows = await db.all<DeltaRow>(with_dismissed(branches, user_id, options));
	const reviews = await reviews_for(db, user_id, rows, options);

	const groups: InboxDigest = {
		unblocked: [],
		needs_you: [],
		unreleased: [],
		stale: [],
		unmapped_repos: [],
		...reviews_field(reviews),
	};
	for (const row of rows) {
		if (row.item_kind === "unreleased" || row.item_kind === "stale") {
			if (row.task_id === null || row.task_title === null) continue;
			const entry: InboxDigestEntry = {
				key: row.item_key,
				task: { id: row.task_id, title: row.task_title, url: task_url_of(row.project_slug, row.task_id) },
				project: project_ref_of(row),
				changed_at: to_iso(row.changed_at),
			};
			if (row.item_kind === "unreleased") groups.unreleased.push(entry);
			else groups.stale.push(entry);
			continue;
		}
		const item = item_of(row);
		if (item === null || !reviews.listed_once(item)) continue;
		if (item.kind === "unblocked") groups.unblocked.push(item);
		else if (item.kind === "needs_you") groups.needs_you.push(item);
		else if (item.kind === "unmapped_repo") groups.unmapped_repos.push(item);
	}
	for (const group of [groups.unblocked, groups.needs_you, groups.unreleased, groups.stale, groups.unmapped_repos]) {
		group.sort(by_changed_desc);
	}
	return ok(groups);
}
