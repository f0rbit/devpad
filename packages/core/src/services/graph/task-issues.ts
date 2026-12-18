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
import { task_issue } from "@devpad/schema/database/schema";
import type { Database } from "@devpad/schema/database/types";
import type { TaskIssue } from "@devpad/schema/types";
import { err, ok, type Result } from "@f0rbit/corpus";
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
 */
export function is_trusted_author(
	association: string | null,
	author_login: string | null,
	app_slug: string | null,
): boolean {
	if (association !== null && (TRUSTED_AUTHOR_ASSOCIATIONS as readonly string[]).includes(association.toUpperCase()))
		return true;
	if (app_slug === null || author_login === null) return false;
	return author_login.toLowerCase() === `${app_slug.toLowerCase()}[bot]`;
}

/**
 * The ownership facts for one task: the mirror binding projected onto the
 * wire shape (`TaskIssueRead` — no installation/repo ids or sync bookkeeping,
 * just what the UI needs) plus the GitHub-owned lock. `detached` mirrors
 * keep the `issue` link but unlock every field.
 */
export function ownership_meta_of(row: TaskIssue, app_slug: string | null): TaskOwnershipMeta {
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
			trusted_author: is_trusted_author(row.author_association, row.author_login, app_slug),
			// AD-25 — a SERVER decision. Task 6.5 replaces this fail-closed
			// placeholder with `resolve_autonomy(labels, user-channel tags)`
			// (batched read); the schema's `.default("notify")` matches.
			autonomy: "notify",
			complete_on: row.complete_on,
			detached: row.detached_at !== null,
		},
		locked_fields: row.detached_at !== null ? [] : [...GITHUB_OWNED_TASK_FIELDS],
	};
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
	for (const row of rows) {
		metas[row.task_id] = ownership_meta_of(row, app_slug);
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
