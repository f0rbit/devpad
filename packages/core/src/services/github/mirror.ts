import type { Project, Task, TaskIssue, TaskIssueState } from "@devpad/schema";
import { task, task_issue, github_repo_sync } from "@devpad/schema/database/schema";
import type { Database } from "@devpad/schema/database/types";
import { err, format_error, ok, try_catch, type Result } from "@f0rbit/corpus";
import { and, desc, eq, isNotNull, isNull, lt, lte, or, sql } from "drizzle-orm";
import { errors, type ServiceError } from "../errors.js";
import { run_atomic } from "../graph/atomic.js";
import { get_task_row, type GraphConflictError } from "../graph/graph.js";
import { rank_between } from "../graph/rank.js";
import { refresh_rollup_chain } from "../graph/rollup.js";
import { write_with_event } from "../graph/outbox.js";
import { type ReopenRejectedError, SqlCompletionEngine } from "../graph/completion.js";
import { bind_repo_sync } from "./repo-map.js";

/**
 * The single mirror writer (AD-5/AD-6/AD-7/AD-22) — `upsert_mirror` is the
 * ONLY code path that writes task state with actor `github`. Every task
 * change goes through `write_with_event` in one `run_atomic` (state + outbox
 * event paired); completions and reopens go through the CompletionEngine,
 * never a direct progress write. A mirror row is "active" while
 * `detached_at IS NULL`; a detached mirror is a fully writable ordinary
 * devpad task (AD-10) and the mirror stops writing to it.
 *
 * Phase 6 (AD-22, H2): mirror identity is "the ACTIVE row for
 * `(repo_id, number)`" (the partial unique index `task_issue_active_repo_
 * number_uniq` guarantees at most one). An event from a foreign installation
 * or a foreign owner SUPERSEDES the active row (detaches it — the previous
 * tenant keeps an ordinary unlocked task); the same owner RE-ATTACHES its
 * newest detached row in the currently mapped project; anything else
 * creates a fresh mirror under a per-repo hourly create cap (AD-26).
 */

export type ClaimedInstallation = { installation_id: number; user_id: string };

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

export type MirrorOrigin = "webhook" | "reconcile" | "backfill";

export type MirrorUpsertOptions = {
	origin: MirrorOrigin;
	/** Per-repo hourly create budget (AD-26); consulted only for creates. */
	create_cap: number;
	/** AD-25 — the devpad channel that FILED this issue (`file_upstream` only). */
	filed_via?: "user" | "api";
};

export type MirrorUpsertOutcome =
	| { kind: "created"; task: Task }
	| { kind: "updated"; task: Task }
	| { kind: "reattached"; task: Task }
	| { kind: "superseded_created"; task: Task }
	| { kind: "throttled" }
	| { kind: "noop"; reason: "stale" | "identical"; task: Task | null };

export const MIRROR_CREATE_CAP_DEFAULT = 30;
export const MIRROR_WINDOW_MS = 60 * 60 * 1000;

export const now_iso = (): string => new Date().toISOString();

export const upsert_mirror = async (
	db: Database,
	installation: ClaimedInstallation,
	issue: MirrorIssue,
	project: Project,
	opts: MirrorUpsertOptions,
): Promise<Result<MirrorUpsertOutcome, MirrorError>> => {
	if (project.owner_id !== installation.user_id) {
		return errors.tenantMismatch(
			`project ${project.id} is not owned by installation ${String(installation.installation_id)}'s claimant`,
		);
	}
	// Supersede / re-attach / create all happen in ONE atomic unit; a unique-
	// index race (two concurrent creates for the same active slot) resolves by
	// re-reading the winner — never by retrying the failed write.
	const first = await upsert_once(db, installation, issue, project, opts);
	if (!first.ok) return first;
	const first_step = first.value;
	if (first_step.kind !== "raced") return ok(first_step);
	const second = await upsert_once(db, installation, issue, project, opts);
	if (!second.ok) return second;
	const second_step = second.value;
	if (second_step.kind === "raced") {
		return errors.storeError("upsert_mirror", "concurrent mirror writes kept winning the partial unique index");
	}
	return ok(second_step);
};

type RaceMarker = { kind: "raced" };

type UpsertStep = Result<MirrorUpsertOutcome | RaceMarker, MirrorError>;

const upsert_once = async (
	db: Database,
	installation: ClaimedInstallation,
	issue: MirrorIssue,
	project: Project,
	opts: MirrorUpsertOptions,
): Promise<UpsertStep> =>
	run_atomic(db, async (): Promise<UpsertStep> => {
		const active = await find_active_mirror(db, issue.repo_id, issue.number);
		if (active !== null) {
			const usable =
				active.installation_id === installation.installation_id &&
				(await task_owned_and_alive(db, active.task_id, installation.user_id));
			if (usable) return update_active(db, issue, active);
			// A foreign installation/owner holds the slot, or the task behind
			// the binding is gone: detach it — the previous tenant keeps an
			// ordinary, unlocked task — then re-attach or create below.
			const superseded = await detach_binding(db, active.task_id);
			if (!superseded) return ok({ kind: "raced" });
		}

		const candidate = await find_reattach_candidate(db, installation, issue, project);
		if (candidate !== null) return reattach(db, installation, issue, candidate, opts.filed_via);

		if (opts.origin !== "backfill") {
			const consumed = await consume_create_budget(db, installation.installation_id, issue, opts.create_cap);
			if (!consumed) return ok({ kind: "throttled" });
		}
		const created = await create_mirror(db, installation.installation_id, issue, project, opts.filed_via);
		if (!created.ok) return created;
		if (!("task" in created.value)) return ok({ kind: "raced" });
		return active === null
			? ok({ kind: "created", task: created.value.task })
			: ok({ kind: "superseded_created", task: created.value.task });
	});

/** Detaches one active binding; false when a concurrent writer detached it first. */
const detach_binding = async (db: Database, task_id: string): Promise<boolean> => {
	const rows = await db
		.update(task_issue)
		.set({ detached_at: now_iso() })
		.where(and(eq(task_issue.task_id, task_id), isNull(task_issue.detached_at)))
		.returning({ task_id: task_issue.task_id });
	return rows.length > 0;
};

// ---------------------------------------------------------------------------
// identity lookups
// ---------------------------------------------------------------------------

/** The ACTIVE row for `(repo_id, number)` — at most one (partial unique index). */
const find_active_mirror = async (db: Database, repo_id: number, number: number): Promise<TaskIssue | null> => {
	const rows = await db
		.select()
		.from(task_issue)
		.where(and(eq(task_issue.repo_id, repo_id), eq(task_issue.number, number), isNull(task_issue.detached_at)))
		.limit(2);
	if (rows.length === 0) return null;
	return rows[0];
};

const task_owned_and_alive = async (db: Database, task_id: string, user_id: string): Promise<boolean> => {
	const current = await get_task_row(db, task_id);
	return current !== null && !current.deleted && current.owner_id === user_id;
};

/** The newest detached row whose task is alive, owned by the installation's user, and in the CURRENTLY mapped project. */
const find_reattach_candidate = async (
	db: Database,
	installation: ClaimedInstallation,
	issue: MirrorIssue,
	project: Project,
): Promise<TaskIssue | null> => {
	const rows = await db
		.select({ issue: task_issue })
		.from(task_issue)
		.innerJoin(task, eq(task.id, task_issue.task_id))
		.where(
			and(
				eq(task_issue.repo_id, issue.repo_id),
				eq(task_issue.number, issue.number),
				isNotNull(task_issue.detached_at),
				eq(task.owner_id, installation.user_id),
				eq(task.deleted, false),
				eq(task.project_id, project.id),
			),
		)
		.orderBy(desc(task_issue.detached_at), desc(task_issue.synced_at))
		.limit(1);
	if (rows.length === 0) return null;
	return rows[0].issue;
};

/** Soft-deletes the task behind a mirrored issue (the `issues.deleted` webhook path) and refreshes the rollup chain. */
export const delete_mirror = async (
	db: Database,
	issue: { installation_id: number; repo_id: number; number: number },
): Promise<Result<{ task_id: string } | null, MirrorError>> => {
	const rows = await db
		.select()
		.from(task_issue)
		.where(
			and(
				eq(task_issue.repo_id, issue.repo_id),
				eq(task_issue.number, issue.number),
				eq(task_issue.installation_id, issue.installation_id),
				isNull(task_issue.detached_at),
			),
		);
	if (rows.length === 0) return ok(null);
	const existing = rows[0];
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
 * AD-10/AD-22 — an App uninstall, a repo removal, a supersede or a released
 * claim DETACHES its mirrors: the `task_issue` rows keep their issue links
 * but gain `detached_at`, and the mirror stops writing. Never deletes
 * anything.
 *
 * - `{ installation_id }` — every active mirror bound to that installation.
 * - `{ installation_id, repo_id }` — one repo's mirrors under it.
 * - `{ repo_id, not_installation_id }` — a repo transfer's receiver detaches
 *   every OTHER installation's active mirrors for that repo.
 */
export type DetachScope =
	| { installation_id: number; repo_id?: number }
	| { repo_id: number; not_installation_id: number };

export const detach_mirrors = async (
	db: Database,
	scope: DetachScope,
): Promise<Result<{ detached: number }, ServiceError>> => {
	const detached_at = now_iso();
	const condition =
		"not_installation_id" in scope
			? and(
					isNull(task_issue.detached_at),
					eq(task_issue.repo_id, scope.repo_id),
					sql`${task_issue.installation_id} <> ${scope.not_installation_id}`,
				)
			: and(
					isNull(task_issue.detached_at),
					eq(task_issue.installation_id, scope.installation_id),
					scope.repo_id === undefined ? undefined : eq(task_issue.repo_id, scope.repo_id),
				);
	const detached = await db
		.update(task_issue)
		.set({ detached_at })
		.where(condition)
		.returning({ task_id: task_issue.task_id });
	return ok({ detached: detached.length });
};

// ---------------------------------------------------------------------------
// update
// ---------------------------------------------------------------------------

const update_active = async (db: Database, issue: MirrorIssue, existing: TaskIssue): Promise<UpsertStep> => {
	const current = await get_task_row(db, existing.task_id);
	if (current === null) return errors.notFound("task", existing.task_id);
	if (is_stale(existing.gh_updated_at, issue.gh_updated_at)) {
		return ok({ kind: "noop", reason: "stale", task: current });
	}
	const changed = mirror_changes(existing, current, issue);
	if (changed.length === 0) return ok({ kind: "noop", reason: "identical", task: current });
	const applied = await apply_mirror_update(db, issue, existing, current, changed);
	if (!applied.ok) return applied;
	return ok({ kind: "updated", task: applied.value.task });
};

const apply_mirror_update = async (
	db: Database,
	issue: MirrorIssue,
	existing: TaskIssue,
	current: Task,
	changed: string[],
): Promise<Result<{ task: Task }, MirrorError>> => {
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
	return ok({ task: written.value.task });
};

// ---------------------------------------------------------------------------
// re-attach (AD-22 rule 3)
// ---------------------------------------------------------------------------

const reattach = async (
	db: Database,
	installation: ClaimedInstallation,
	issue: MirrorIssue,
	candidate: TaskIssue,
	filed_via: "user" | "api" | undefined,
): Promise<UpsertStep> => {
	const current = await get_task_row(db, candidate.task_id);
	if (current === null) return errors.notFound("task", candidate.task_id);

	// Clear `detached_at` and rebind the installation — GitHub-owned fields
	// re-lock and take GitHub's values through the normal update (AD-6).
	const revived = await db
		.update(task_issue)
		.set({
			detached_at: null,
			installation_id: installation.installation_id,
			...(filed_via !== undefined ? { filed_via } : {}),
		})
		.where(and(eq(task_issue.task_id, candidate.task_id), isNotNull(task_issue.detached_at)))
		.returning();
	if (revived.length === 0) return ok({ kind: "raced" });

	const updated = await apply_mirror_update(db, issue, { ...candidate, detached_at: null }, current, [
		...mirror_changes(candidate, current, issue),
	]);
	if (!updated.ok) return updated;
	return ok({ kind: "reattached", task: updated.value.task });
};

// ---------------------------------------------------------------------------
// create
// ---------------------------------------------------------------------------

type CreateOutcome = { task: Task } | RaceMarker;

const create_mirror = async (
	db: Database,
	installation_id: number,
	issue: MirrorIssue,
	project: Project,
	filed_via: "user" | "api" | undefined,
): Promise<Result<CreateOutcome, MirrorError>> => {
	const id = `task_${crypto.randomUUID()}`;
	const rank = await next_root_rank(db, project.id);

	const written = await write_with_event(
		db,
		async (): Promise<Result<{ task: Task }, MirrorError | RaceMarker>> => {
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

			// Insert-then-resolve-unique-violation (as for stage events): a
			// concurrent create for the same active slot loses the partial
			// unique index; the marker rolls this whole unit back and the
			// caller re-reads the winner instead of retrying.
			const issue_insert = try_catch(
				async () => {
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
						filed_via: filed_via ?? null,
						comments: issue.comments,
						gh_updated_at: issue.gh_updated_at,
						complete_on: "closed",
						closed_at: issue.state === "closed" ? (issue.closed_at ?? issue.gh_updated_at) : null,
						synced_at: now_iso(),
					});
					return true;
				},
				(cause): RaceMarker | ServiceError =>
					is_unique_violation(cause) ? { kind: "raced" } : { kind: "db_error", message: format_error(cause) },
			);
			if (!issue_insert.ok) return err(issue_insert.error);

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
	if (!written.ok) {
		const failure = written.error;
		if (failure.kind === "raced") return ok({ kind: "raced" });
		return err(failure);
	}

	// An issue can arrive already closed (backfill of old issues): the fresh
	// task completes immediately through the engine — the same single
	// completion entrypoint a later close event uses (upsertTask's
	// fresh-complete pattern: write first, engine after).
	if (issue.state === "closed") {
		const engine = new SqlCompletionEngine(db);
		const complete_result = await engine.complete(id, "github", written.value.task.rev);
		if (!complete_result.ok) return complete_result;
		return ok({ task: complete_result.value.completed });
	}
	return ok({ task: written.value.task });
};

const is_unique_violation = (cause: unknown): boolean => {
	const message = cause instanceof Error ? cause.message : String(cause);
	return message.includes("UNIQUE constraint failed");
};

// ---------------------------------------------------------------------------
// AD-26 — the per-repo hourly create budget
// ---------------------------------------------------------------------------

/**
 * ONE guarded UPDATE on `github_repo_sync`: rolls the window when
 * `mirror_window_start` is older than an hour, else increments the count —
 * and only while under the cap. Zero rows → throttled: bump
 * `throttled_count` (counted, never lost — reconcile re-drives the run) and
 * refuse the create. A repo with no sync row yet binds one first and
 * consumes its first slot.
 */
const consume_create_budget = async (
	db: Database,
	installation_id: number,
	issue: MirrorIssue,
	create_cap: number,
): Promise<boolean> => {
	const now = now_iso();
	const cutoff = new Date(Date.now() - MIRROR_WINDOW_MS).toISOString();
	const attempt = async (): Promise<number> => {
		const consumed = await db
			.update(github_repo_sync)
			.set({
				mirror_window_start: sql`CASE WHEN ${github_repo_sync.mirror_window_start} IS NULL OR ${github_repo_sync.mirror_window_start} <= ${cutoff} THEN ${now} ELSE ${github_repo_sync.mirror_window_start} END`,
				mirror_window_count: sql`CASE WHEN ${github_repo_sync.mirror_window_start} IS NULL OR ${github_repo_sync.mirror_window_start} <= ${cutoff} THEN 1 ELSE ${github_repo_sync.mirror_window_count} + 1 END`,
			})
			.where(
				and(
					eq(github_repo_sync.repo_id, issue.repo_id),
					or(
						isNull(github_repo_sync.mirror_window_start),
						lte(github_repo_sync.mirror_window_start, cutoff),
						lt(github_repo_sync.mirror_window_count, create_cap),
					),
				),
			)
			.returning({ repo_id: github_repo_sync.repo_id });
		return consumed.length;
	};
	if ((await attempt()) > 0) return true;

	const rows = await db
		.select({ repo_id: github_repo_sync.repo_id })
		.from(github_repo_sync)
		.where(eq(github_repo_sync.repo_id, issue.repo_id));
	if (rows.length > 0) {
		await db
			.update(github_repo_sync)
			.set({ throttled_count: sql`${github_repo_sync.throttled_count} + 1` })
			.where(eq(github_repo_sync.repo_id, issue.repo_id));
		return false;
	}
	// First-ever event for a repo the bind path hasn't seeded yet: bind the
	// row (THE sync-row upsert) and consume its first slot.
	await bind_repo_sync(db, {
		repo_id: issue.repo_id,
		repo: issue.repo,
		installation_id,
		project_id: undefined,
	});
	if ((await attempt()) > 0) return true;
	await db
		.update(github_repo_sync)
		.set({ throttled_count: sql`${github_repo_sync.throttled_count} + 1` })
		.where(eq(github_repo_sync.repo_id, issue.repo_id));
	return false;
};

// ---------------------------------------------------------------------------
// pure helpers
// ---------------------------------------------------------------------------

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
