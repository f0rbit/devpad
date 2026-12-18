/**
 * @module core/services/graph/task-issues
 *
 * devpad inbox (AD-19, task 1.7) — the read side of the mirror binding.
 * `issues_for` is the ONE batched reader for `task_issue` (mirrors
 * `rollups_for`'s shape/style — one indexed map, D1-param-chunked via
 * `batchedQuery`, never N+1); every task read (list/get/tree/near/ready/
 * `projects.graph`) fills its `issue` + `locked_fields` from it. The write
 * side lives in `graph/ownership.ts` (task 1.4).
 */
import { GITHUB_OWNED_TASK_FIELDS, type TaskOwnershipMeta } from "@devpad/schema";
import { task_issue, task_tag, tag } from "@devpad/schema/database/schema";
import type { Database } from "@devpad/schema/database/types";
import type { TaskIssue } from "@devpad/schema/types";
import { AUTONOMY_TAGS, resolve_autonomy } from "@devpad/schema/inbox";
import { err, ok, type Result } from "@f0rbit/corpus";
import { and, eq } from "drizzle-orm";
import { batchedQuery } from "../batch.js";
import type { ServiceError } from "../errors.js";

/** GitHub `author_association` values whose issues may drive auto mode (AD-16). */
export const TRUSTED_AUTHOR_ASSOCIATIONS = ["OWNER", "MEMBER", "COLLABORATOR"] as const;

/**
 * The single trust decision for a mirrored issue's author: a repo insider by
 * association, or the devpad GitHub App's own bot (`<slug>[bot]`, the author
 * of issues filed through file-upstream). With no App slug (unconfigured, or
 * a caller that does not serve the wire) only the association counts, so a
 * missing slug can only ever fail closed. GitHub logins are case-insensitive.
 *
 * AD-25 (task 6.5): the bot counts ONLY when the filing request came from
 * the user channel (`filed_via === "user"` — AD-6's channel recorded by
 * `file_upstream`). An issue the App filed on behalf of an API key, or a
 * pre-0032 row (`filed_via` null), is untrusted; the association rule is
 * unchanged (GitHub computes it server-side from the signed payload).
 */
export function is_trusted_author(
	association: string | null,
	author_login: string | null,
	app_slug: string | null,
	filed_via: "user" | "api" | null = null,
): boolean {
	if (association !== null && (TRUSTED_AUTHOR_ASSOCIATIONS as readonly string[]).includes(association.toUpperCase()))
		return true;
	if (filed_via !== "user") return false;
	if (app_slug === null || author_login === null) return false;
	return author_login.toLowerCase() === `${app_slug.toLowerCase()}[bot]`;
}

/**
 * The ownership facts for one task: the mirror binding projected onto the
 * wire shape (`TaskIssueRead` — no installation/repo ids or sync bookkeeping,
 * just what the UI needs) plus the GitHub-owned lock. `detached` mirrors
 * keep the `issue` link but unlock every field. `autonomy` (AD-25) is the
 * server's ladder decision over the mirror's labels and `user_autonomy_tags`
 * — the `task_tag.added_via = "user"` autonomy tags only, never raw tags.
 */
export function ownership_meta_of(
	row: TaskIssue,
	app_slug: string | null,
	user_autonomy_tags: readonly string[] = [],
): TaskOwnershipMeta {
	return {
		issue: {
			repo: row.repo,
			number: row.number,
			url: row.url,
			state: row.state,
			state_reason: row.state_reason,
			labels: row.labels,
			comments: row.comments,
			author_login: row.author_login,
			trusted_author: is_trusted_author(row.author_association, row.author_login, app_slug, row.filed_via),
			autonomy: resolve_autonomy(row.labels, user_autonomy_tags),
			complete_on: row.complete_on,
			detached: row.detached_at !== null,
		},
		locked_fields: row.detached_at !== null ? [] : [...GITHUB_OWNED_TASK_FIELDS],
	};
}

/**
 * AD-25 — the autonomy tags each task carries on the USER channel only
 * (`task_tag.added_via = "user"`, restricted to `AUTONOMY_TAGS`' titles).
 * One chunked `task_tag ⋈ tag` read; a task id with no such tags is absent
 * from the map (callers fall back to `[]`). `Partial<Record>` keeps the
 * `?? []` fallback honest — noUncheckedIndexedAccess is off, so a plain
 * Record lies about missing keys.
 */
async function user_autonomy_tags_of(db: Database, task_ids: string[]): Promise<Partial<Record<string, string[]>>> {
	const autonomy_tag_titles = new Set<string>(Object.values(AUTONOMY_TAGS));
	const rows = await batchedQuery(
		task_ids,
		(condition) =>
			db
				.select({ task_id: task_tag.task_id, title: tag.title })
				.from(task_tag)
				.innerJoin(tag, eq(task_tag.tag_id, tag.id))
				.where(and(condition, eq(task_tag.added_via, "user"))),
		task_tag.task_id,
		1,
	);
	const tags: Partial<Record<string, string[]>> = {};
	for (const row of rows) {
		if (!autonomy_tag_titles.has(row.title)) continue;
		(tags[row.task_id] ??= []).push(row.title);
	}
	return tags;
}

/**
 * Batch-reads the ownership facts for a set of task ids. Every id in
 * `task_ids` gets an entry — a non-mirrored task reads `{ issue: null,
 * locked_fields: [] }`, so callers never branch on a missing key.
 */
export async function issues_for(
	db: Database,
	task_ids: string[],
	app_slug: string | null = null,
): Promise<Result<Record<string, TaskOwnershipMeta>, ServiceError>> {
	const metas: Record<string, TaskOwnershipMeta> = {};
	for (const id of task_ids) metas[id] = { issue: null, locked_fields: [] };
	if (task_ids.length === 0) return ok(metas);

	const rows = await batchedQuery(
		task_ids,
		(condition) => db.select().from(task_issue).where(condition),
		task_issue.task_id,
	);
	// AD-25 — autonomy needs the user-channel tags of the MIRRORED tasks
	// only, so the extra chunked read covers at most `rows.length` ids.
	const mirrored_ids = rows.map((row) => row.task_id);
	const user_tags = await user_autonomy_tags_of(db, mirrored_ids);
	for (const row of rows) {
		metas[row.task_id] = ownership_meta_of(row, app_slug, user_tags[row.task_id] ?? []);
	}
	return ok(metas);
}

/** Enriches plain task rows (graph primitives' `Task[]`) into `TaskRead[]` in one batched read. */
export async function attach_ownership<T extends { id: string }>(
	db: Database,
	tasks: T[],
	app_slug: string | null = null,
): Promise<Result<(T & TaskOwnershipMeta)[], ServiceError>> {
	const metas = await issues_for(
		db,
		tasks.map((t) => t.id),
		app_slug,
	);
	if (!metas.ok) return err(metas.error);
	return ok(tasks.map((t) => ({ ...t, ...metas.value[t.id] })));
}
