import type { Project, Task, TaskIssue, TaskIssueState } from "@devpad/schema";
import { task, task_issue } from "@devpad/schema/database/schema";
import type { Database } from "@devpad/schema/database/types";
import { ok, type Result } from "@f0rbit/corpus";
import { and, eq, isNull, sql } from "drizzle-orm";
import { errors, type ServiceError } from "../errors.js";
import { get_task_row, type GraphConflictError } from "../graph/graph.js";
import { rank_between } from "../graph/rank.js";
import { refresh_rollup_chain } from "../graph/rollup.js";
import { write_with_event } from "../graph/outbox.js";
import { type ReopenRejectedError, SqlCompletionEngine } from "../graph/completion.js";

/**
 * The single mirror writer (AD-5/AD-6/AD-7) — `upsert_mirror` is the ONLY
 * code path that writes task state with actor `github`. Every task change
 * goes through `write_with_event` in one `run_atomic` (state + outbox event
 * paired); completions and reopens go through the CompletionEngine, never a
 * direct progress write. A mirror row is "active" while `detached_at IS
 * NULL`; a detached mirror is a fully writable ordinary devpad task (AD-10)
 * and the mirror stops writing to it.
 */

export type MirrorIssue = {
	repo_id: number;
	repo: string;
	number: number;
	title: string;
	body: string | null;
	url: string;
	node_id: string;
	state: TaskIssueState;
	state_reason: string | null;
	labels: string[];
	author_login: string | null;
	author_association: string | null;
	comments: number;
	gh_updated_at: string | null;
	closed_at?: string | null;
};

export type MirrorError = ServiceError | GraphConflictError | ReopenRejectedError;

export type MirrorUpsertOutcome =
	| { kind: "created"; task: Task }
	| { kind: "updated"; task: Task }
	| { kind: "noop"; reason: "stale" | "identical" | "detached"; task: Task | null };

export const now_iso = (): string => new Date().toISOString();

export const upsert_mirror = async (
	db: Database,
	installation_id: number,
	issue: MirrorIssue,
	project: Project,
): Promise<Result<MirrorUpsertOutcome, MirrorError>> => {
	const existing = await find_mirror(db, issue.repo_id, issue.number);
	if (!existing) return create_mirror(db, installation_id, issue, project);
	if (existing.detached_at != null) return ok({ kind: "noop", reason: "detached", task: null });

	const current = await get_task_or_fail(db, existing.task_id);
	if (!current.ok) return current;

	if (is_stale(existing.gh_updated_at, issue.gh_updated_at)) {
		return ok({ kind: "noop", reason: "stale", task: current.value });
	}

	const changed = mirror_changes(existing, current.value, issue);
	if (changed.length === 0) return ok({ kind: "noop", reason: "identical", task: current.value });

	return apply_mirror_update(db, issue, existing, current.value, changed);
};

/** Soft-deletes the task behind a mirrored issue (the `issues.deleted` webhook path) and refreshes the rollup chain. */
export const delete_mirror = async (
	db: Database,
	issue: { repo_id: number; number: number },
): Promise<Result<{ task_id: string } | null, MirrorError>> => {
	const existing = await find_mirror(db, issue.repo_id, issue.number);
	if (!existing) return ok(null);
	const current = await get_task_row(db, existing.task_id);
	if (!current || current.deleted) return ok(null);

	return write_with_event(
		db,
		async (): Promise<Result<{ task_id: string } | null, MirrorError>> => {
			const updated = await db
				.update(task)
				.set({ deleted: true, updated_at: now_iso() })
				.where(and(eq(task.id, existing.task_id), eq(task.deleted, false)))
				.returning();
			if (updated.length === 0) return ok(null);
			const deleted = updated[0];
			const rollup_result = await refresh_rollup_chain(db, deleted.parent_id);
			if (!rollup_result.ok) return rollup_result;
			return ok({ task_id: deleted.id });
		},
		(deleted) =>
			deleted && {
				kind: "task.updated",
				subject_id: deleted.task_id,
				project_id: current.project_id,
				actor: "github",
				payload: { kind: "task.updated", fields: ["deleted"] },
			},
	);
};

/**
 * AD-10 — an App uninstall or a repo removal DETACHES its mirrors: the
 * `task_issue` rows keep their issue links but gain `detached_at`, and the
 * mirror stops writing. Never deletes anything.
 */
export type DetachScope = { installation_id: number } | { repo_id: number };

export const detach_mirrors = async (
	db: Database,
	scope: DetachScope,
): Promise<Result<{ detached: number }, ServiceError>> => {
	const detached_at = now_iso();
	const condition =
		"installation_id" in scope
			? and(isNull(task_issue.detached_at), eq(task_issue.installation_id, scope.installation_id))
			: and(isNull(task_issue.detached_at), eq(task_issue.repo_id, scope.repo_id));
	const detached = await db.update(task_issue).set({ detached_at }).where(condition).returning({
		task_id: task_issue.task_id,
	});
	return ok({ detached: detached.length });
};

// ---------------------------------------------------------------------------
// create
// ---------------------------------------------------------------------------

const create_mirror = async (
	db: Database,
	installation_id: number,
	issue: MirrorIssue,
	project: Project,
): Promise<Result<MirrorUpsertOutcome, MirrorError>> => {
	const id = `task_${crypto.randomUUID()}`;
	const rank = await next_root_rank(db, project.id);

	const written = await write_with_event(
		db,
		async (): Promise<Result<{ task: Task }, MirrorError>> => {
			const inserted = await db
				.insert(task)
				.values({
					id,
					owner_id: project.owner_id,
					project_id: project.id,
					title: issue.title,
					description: issue.body,
					parent_id: null,
					rank,
					created_by: "github",
					modified_by: "github",
					updated_at: now_iso(),
				})
				.returning();
			if (inserted.length === 0) return errors.dbError("mirror task insert returned no row");
			const created = inserted[0];

			await db.insert(task_issue).values({
				task_id: id,
				installation_id,
				repo_id: issue.repo_id,
				repo: issue.repo,
				number: issue.number,
				url: issue.url,
				node_id: issue.node_id,
				state: issue.state,
				state_reason: issue.state_reason,
				labels: issue.labels,
				author_login: issue.author_login,
				author_association: issue.author_association,
				comments: issue.comments,
				gh_updated_at: issue.gh_updated_at,
				complete_on: "closed",
				closed_at: issue.state === "closed" ? (issue.closed_at ?? issue.gh_updated_at) : null,
				synced_at: now_iso(),
			});

			return ok({ task: created });
		},
		(value) => ({
			kind: "task.created",
			subject_id: value.task.id,
			project_id: value.task.project_id,
			actor: "github",
			payload: { kind: "task.created", title: value.task.title },
		}),
	);
	if (!written.ok) return written;

	// An issue can arrive already closed (backfill of old issues): the fresh
	// task completes immediately through the engine — the same single
	// completion entrypoint a later close event uses (upsertTask's
	// fresh-complete pattern: write first, engine after).
	if (issue.state === "closed") {
		const engine = new SqlCompletionEngine(db);
		const complete_result = await engine.complete(id, "github", written.value.task.rev);
		if (!complete_result.ok) return complete_result;
		return ok({ kind: "created", task: complete_result.value.completed });
	}
	return ok({ kind: "created", task: written.value.task });
};

// ---------------------------------------------------------------------------
// update
// ---------------------------------------------------------------------------

const apply_mirror_update = async (
	db: Database,
	issue: MirrorIssue,
	existing: TaskIssue,
	current: Task,
	changed: string[],
): Promise<Result<MirrorUpsertOutcome, MirrorError>> => {
	const engine = new SqlCompletionEngine(db);
	const closing = existing.state === "open" && issue.state === "closed";
	const reopening = existing.state === "closed" && issue.state === "open";

	const written = await write_with_event(
		db,
		async (): Promise<Result<{ task: Task }, MirrorError>> => {
			let task_row = current;
			const task_fields = {
				...(changed.includes("title") ? { title: issue.title } : {}),
				...(changed.includes("description") ? { description: issue.body } : {}),
			};
			if (Object.keys(task_fields).length > 0) {
				const updated = await db
					.update(task)
					.set({ ...task_fields, modified_by: "github", updated_at: now_iso() })
					.where(eq(task.id, current.id))
					.returning();
				if (updated.length > 0) task_row = updated[0];
			}

			await db
				.update(task_issue)
				.set({
					repo: issue.repo,
					url: issue.url,
					node_id: issue.node_id,
					state: issue.state,
					state_reason: issue.state_reason,
					labels: issue.labels,
					author_login: issue.author_login,
					author_association: issue.author_association,
					comments: issue.comments,
					gh_updated_at: issue.gh_updated_at,
					closed_at: issue.state === "closed" ? (existing.closed_at ?? issue.closed_at ?? issue.gh_updated_at) : null,
					synced_at: now_iso(),
				})
				.where(eq(task_issue.task_id, existing.task_id));

			// AD-7 — state direction GitHub → devpad, through the engine's
			// guarded paths. `complete_on: "released"` defers completion to the
			// release event (phase 2); the close is only recorded here.
			if (reopening) {
				if (task_row.progress === "COMPLETED") {
					const reopen_result = await engine.reopen(task_row.id, "github");
					if (!reopen_result.ok) return reopen_result;
					task_row = reopen_result.value.reopened;
				}
			} else if (closing && existing.complete_on === "closed") {
				if (task_row.progress !== "COMPLETED") {
					const complete_result = await engine.complete(task_row.id, "github", task_row.rev);
					if (!complete_result.ok) return complete_result;
					task_row = complete_result.value.completed;
				}
			}
			return ok({ task: task_row });
		},
		(value) => ({
			kind: "task.updated",
			subject_id: value.task.id,
			project_id: value.task.project_id,
			actor: "github",
			payload: { kind: "task.updated", fields: changed },
		}),
	);
	if (!written.ok) return written;
	return ok({ kind: "updated", task: written.value.task });
};

// ---------------------------------------------------------------------------
// pure helpers
// ---------------------------------------------------------------------------

const find_mirror = async (db: Database, repo_id: number, number: number): Promise<TaskIssue | null> => {
	const rows = await db
		.select()
		.from(task_issue)
		.where(and(eq(task_issue.repo_id, repo_id), eq(task_issue.number, number)));
	return rows[0] ?? null;
};

const get_task_or_fail = async (db: Database, task_id: string): Promise<Result<Task, MirrorError>> => {
	const current = await get_task_row(db, task_id);
	if (!current) return errors.notFound("task", task_id);
	return ok(current);
};

/**
 * Idempotency (AD-7 reconcile): an issue payload OLDER than the one already
 * mirrored is dropped — `gh_updated_at` is GitHub's ISO-8601 UTC stamp, so
 * the strings order lexically. Identical payloads are caught by the field
 * diff in `upsert_mirror` before any write happens.
 */
const is_stale = (mirrored_at: string | null, next_at: string | null): boolean => {
	if (mirrored_at == null || next_at == null) return false;
	return next_at < mirrored_at;
};

/**
 * Field-level diff between the mirrored state (task_issue row + task row)
 * and the incoming issue. Task-owned columns (`title`, `description`) diff
 * against the task row; everything else against the task_issue row.
 */
const mirror_changes = (existing: TaskIssue, current: Task, issue: MirrorIssue): string[] => {
	const changed: string[] = [];
	if (current.title !== issue.title) changed.push("title");
	if (current.description !== issue.body) changed.push("description");
	if (existing.state !== issue.state) changed.push("state");
	if (existing.state_reason !== issue.state_reason) changed.push("state_reason");
	if (existing.labels.join("\u0000") !== issue.labels.join("\u0000")) changed.push("labels");
	if (existing.comments !== issue.comments) changed.push("comments");
	if (existing.url !== issue.url) changed.push("url");
	if (existing.node_id !== issue.node_id) changed.push("node_id");
	if (existing.author_login !== issue.author_login) changed.push("author_login");
	if (existing.author_association !== issue.author_association) changed.push("author_association");
	if (existing.repo !== issue.repo) changed.push("repo");
	return changed;
};

/** Appends after the project's last ranked root task, exactly like `goals.ts` ranks new siblings. */
const next_root_rank = async (db: Database, project_id: string): Promise<string> => {
	const rows = await db.all<{ rank: string }>(
		// raw SQL: drizzle has no easy "max lexical rank" — rank keys sort lexically
		sql`SELECT rank FROM task WHERE project_id = ${project_id} AND parent_id IS NULL AND deleted = 0 ORDER BY rank DESC LIMIT 1`,
	);
	const top = rows[0]?.rank ?? null;
	return rank_between(top === "" ? null : top, null);
};
