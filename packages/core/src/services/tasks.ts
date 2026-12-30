import type { TaskWithDetails, UpdateData, UpsertTag, UpsertTodo } from "@devpad/schema";
import type { ActionType } from "@devpad/schema/database";
import { action, codebase_tasks, task, task_tag } from "@devpad/schema/database/schema";
import type { Database } from "@devpad/schema/database/types";
import { err, ok, type Result } from "@f0rbit/corpus";
import { and, eq, inArray, notInArray, type SQL, sql } from "drizzle-orm";
import { batchedQuery, D1_PARAM_LIMIT } from "./batch.js";
import { errors, type ServiceError } from "./errors.js";
import { scan_context_stored } from "@devpad/schema/validation";
import { SqlCompletionEngine } from "./graph/completion.js";
import { get_task_row, type GraphConflictError } from "./graph/graph.js";
import { legacy_goal_id } from "./graph/legacy-goal.js";
import { type EmitEventInput, write_with_event } from "./graph/outbox.js";
import { GITHUB_OWNED_TASK_FIELDS, HUMAN_ONLY_KINDS, summary_violation } from "@devpad/schema";
import { check_human_kind_change, is_human_only_kind } from "./graph/human-kind.js";
import { check_pending_signoff } from "./graph/signoff-guard.js";
import { check_owned_fields } from "./graph/ownership.js";
import { refresh_rollup_chain } from "./graph/rollup.js";
import { issues_for } from "./graph/task-issues.js";
import { getTaskTags, upsertTag } from "./tags.js";

export type Task = TaskWithDetails;

// v2.4 (task A5.2) — milestone/goal-kind rows now live in this same `task`
// table (the fold). Every pre-fold "list of tasks" read path must keep
// excluding them, exactly as if they were still in their own frozen tables —
// a milestone/goal surfacing in a flat task list would be a real compat
// regression (`phase`/`approval` kinds stay visible; only the two fold kinds
// are legacy-API-invisible). Graph-level primitives (`ancestors`/`subtree`/
// `ready`/rollups in `services/graph/*`) intentionally do NOT apply this
// filter — folding them into the tree for those is the whole point.
const NOT_FOLD_KIND = notInArray(task.kind, ["milestone", "goal"]);

type ReadOptions = { include_deleted?: boolean };

async function fetchTasksWithDetails(
	db: Database,
	where_conditions: (SQL | undefined)[],
	app_slug: string | null,
	{ include_deleted = false }: ReadOptions = {},
): Promise<Result<Task[], ServiceError>> {
	const fetched_tasks = await db
		.select()
		.from(task)
		.leftJoin(codebase_tasks, eq(task.codebase_task_id, codebase_tasks.id))
		.where(and(NOT_FOLD_KIND, include_deleted ? undefined : eq(task.deleted, false), ...where_conditions));

	const tasks: Task[] = [];
	for (const t of fetched_tasks) {
		if (t.codebase_tasks === null) {
			tasks.push({ task: t.task, codebase_tasks: null, tags: [], issue: null, locked_fields: [] });
			continue;
		}
		const context = scan_context_stored.safeParse(t.codebase_tasks.context);
		if (!context.success) {
			return err({
				kind: "store_error",
				operation: "read_codebase_task_context",
				message: `codebase_tasks.context (${t.codebase_tasks.id}): ${context.error.message}`,
			});
		}
		tasks.push({
			task: t.task,
			codebase_tasks: { ...t.codebase_tasks, context: context.data },
			tags: [],
			issue: null,
			locked_fields: [],
		});
	}

	const task_ids = tasks.map((t) => t.task.id);
	if (task_ids.length > 0) {
		const tags = await batchedQuery(
			task_ids,
			(condition) => db.select().from(task_tag).where(condition),
			task_tag.task_id,
		);

		const mapped_tags = new Map<string, string[]>();
		for (const t of tags) {
			const existing = mapped_tags.get(t.task_id) ?? [];
			existing.push(t.tag_id);
			mapped_tags.set(t.task_id, existing);
		}

		for (const t of tasks) {
			t.tags = mapped_tags.get(t.task.id) ?? [];
		}
	}

	// devpad inbox (AD-19, task 1.7) — the mirror binding + GitHub-owned lock
	// ride every read; `issues_for` is the batched reader (one indexed IN
	// query, never N+1).
	const metas_result = await issues_for(db, task_ids, app_slug);
	if (!metas_result.ok) return err(metas_result.error);
	for (const t of tasks) {
		const meta = metas_result.value[t.task.id];
		t.issue = meta.issue;
		t.locked_fields = meta.locked_fields;
	}

	await derive_goal_ids(db, tasks);

	return ok(tasks);
}

/**
 * `task.goal_id` is only physically written for pre-fold goals (see
 * `legacy_goal_id`); a task under a post-fold goal links through
 * `parent_id`. Surface the same `goal_id` the API always exposed by
 * deriving it from a goal-kind parent.
 */
async function derive_goal_ids(db: Database, tasks: Task[]): Promise<void> {
	const unlinked = tasks.filter((t) => t.task.goal_id === null && t.task.parent_id !== null);
	if (unlinked.length === 0) return;
	const parent_ids = [...new Set(unlinked.map((t) => t.task.parent_id).filter((id) => id !== null))];
	const parents = await batchedQuery(
		parent_ids,
		(condition) => db.select({ id: task.id, kind: task.kind }).from(task).where(condition),
		task.id,
	);
	const goal_parents = new Set(parents.filter((p) => p.kind === "goal").map((p) => p.id));
	for (const t of unlinked) {
		if (t.task.parent_id !== null && goal_parents.has(t.task.parent_id)) t.task.goal_id = t.task.parent_id;
	}
}

/**
 * The readers below take `app_slug` (the devpad GitHub App's slug) so a
 * mirrored issue's `trusted_author` can count the App's own bot. Callers that
 * serve the wire pass it; the `null` default (internal reads) only ever
 * fails closed — association-only trust.
 */
export async function getUserTasks(
	db: Database,
	user_id: string,
	app_slug: string | null = null,
): Promise<Result<Task[], ServiceError>> {
	return fetchTasksWithDetails(db, [eq(task.owner_id, user_id)], app_slug);
}

export async function getProjectTasks(
	db: Database,
	project_id: string,
	app_slug: string | null = null,
): Promise<Result<Task[], ServiceError>> {
	return fetchTasksWithDetails(db, [eq(task.project_id, project_id)], app_slug);
}

export async function getTasksByTag(
	db: Database,
	tag_id: string,
	app_slug: string | null = null,
): Promise<Result<Task[], ServiceError>> {
	const task_tag_relations = await db
		.select({ task_id: task_tag.task_id })
		.from(task_tag)
		.where(eq(task_tag.tag_id, tag_id));
	const task_ids = task_tag_relations.map((rel) => rel.task_id);

	if (task_ids.length === 0) return ok([]);

	if (task_ids.length <= D1_PARAM_LIMIT) {
		// inarray-small: bounded by the D1_PARAM_LIMIT guard above
		return fetchTasksWithDetails(db, [inArray(task.id, task_ids)], app_slug);
	}

	const all_tasks: Task[] = [];
	for (let i = 0; i < task_ids.length; i += D1_PARAM_LIMIT) {
		const chunk = task_ids.slice(i, i + D1_PARAM_LIMIT);
		// inarray-small: manually chunked at D1_PARAM_LIMIT above
		const result = await fetchTasksWithDetails(db, [inArray(task.id, chunk)], app_slug);
		if (!result.ok) return result;
		all_tasks.push(...result.value);
	}
	return ok(all_tasks);
}

export async function getTask(
	db: Database,
	task_id: string,
	app_slug: string | null = null,
	options: ReadOptions = {},
): Promise<Result<Task | null, ServiceError>> {
	const tasks_result = await fetchTasksWithDetails(db, [eq(task.id, task_id)], app_slug, options);
	if (!tasks_result.ok) return tasks_result;
	return ok(tasks_result.value[0] || null);
}

type DeletedTask = Pick<Task["task"], "id" | "title" | "project_id" | "parent_id">;

/** Read-only: names why the guarded delete matched no row. */
async function delete_refusal(
	db: Database,
	task_id: string,
	owner_id: string,
	auth_channel: "user" | "api",
	force: boolean,
): Promise<Result<never, ServiceError>> {
	const current = await get_task_row(db, task_id);
	if (!current || current.deleted || current.owner_id !== owner_id) return errors.notFound("task", task_id);
	if (current.kind === "milestone" || current.kind === "goal") {
		return err({
			kind: "bad_request",
			message: `Task ${task_id} is a ${current.kind}: delete it as a ${current.kind}`,
		});
	}
	if (auth_channel === "api" && is_human_only_kind(current.kind)) {
		return errors.approvalChannel(
			task_id,
			`Task ${task_id} is a ${current.kind} task — only a human (auth_channel=user) may delete it`,
		);
	}
	if (auth_channel === "api" && current.protected && !force) {
		return err({
			kind: "protected",
			entity_id: task_id,
			message: `Task ${task_id} is protected. Pass force=true to override.`,
			modified_by: current.modified_by,
			modified_at: current.updated_at,
		});
	}
	const rows = await db.all<{ n: number }>(
		sql`SELECT COUNT(*) AS n FROM task WHERE parent_id = ${task_id} AND deleted = 0`,
	);
	const count = rows.at(0)?.n ?? 0;
	return err({
		kind: "conflict",
		resource: "task",
		id: task_id,
		reason: count > 0 ? "has_children" : "modified",
		count,
		message:
			count > 0
				? `Task ${task_id} has ${String(count)} live child task(s): delete or move them first`
				: `Task ${task_id} was modified concurrently`,
	});
}

/**
 * Soft delete, never a cascade. Every rule sits in the UPDATE's WHERE clause
 * so a concurrent child create or kind change cannot slip past it.
 */
export async function delete_task(
	db: Database,
	task_id: string,
	owner_id: string,
	auth_channel: "user" | "api",
	force = false,
): Promise<Result<{ id: string }, ServiceError>> {
	const api_guards =
		auth_channel === "user"
			? undefined
			: and(
					// inarray-small: HUMAN_ONLY_KINDS is a fixed 2-entry enum
					notInArray(task.kind, [...HUMAN_ONLY_KINDS]),
					force ? undefined : eq(task.protected, false),
				);

	const written = await write_with_event(
		db,
		async (): Promise<Result<DeletedTask | null, ServiceError>> => {
			const rows = await db
				.update(task)
				.set({
					deleted: true,
					rev: sql`${task.rev} + 1`,
					modified_by: auth_channel,
					updated_at: sql`CURRENT_TIMESTAMP`,
				})
				.where(
					and(
						eq(task.id, task_id),
						eq(task.owner_id, owner_id),
						eq(task.deleted, false),
						NOT_FOLD_KIND,
						api_guards,
						sql`NOT EXISTS (SELECT 1 FROM task c WHERE c.parent_id = ${task.id} AND c.deleted = 0)`,
					),
				)
				.returning({ id: task.id, title: task.title, project_id: task.project_id, parent_id: task.parent_id });
			const deleted = rows.at(0);
			if (!deleted) return ok(null);
			const rollup_result = await refresh_rollup_chain(db, deleted.parent_id);
			if (!rollup_result.ok) return rollup_result;
			return ok(deleted);
		},
		(deleted) =>
			deleted && {
				kind: "task.updated",
				subject_id: deleted.id,
				project_id: deleted.project_id,
				actor: auth_channel,
				payload: { kind: "task.updated", fields: ["deleted"] },
			},
	);
	if (!written.ok) return written;
	const deleted = written.value;
	if (!deleted) return delete_refusal(db, task_id, owner_id, auth_channel, force);

	const action_result = await addTaskAction(db, {
		owner_id,
		task_id: deleted.id,
		title: deleted.title,
		type: "DELETE_TASK",
		description: "Deleted task",
		project_id: deleted.project_id,
		channel: auth_channel,
	});
	if (!action_result.ok) return action_result;
	return ok({ id: deleted.id });
}

export async function addTaskAction(
	db: Database,
	{
		owner_id,
		task_id,
		title,
		type,
		description,
		project_id,
		channel = "user",
	}: {
		owner_id: string;
		task_id: string;
		title: string;
		type: ActionType;
		description: string;
		project_id: string | null;
		channel?: "user" | "api";
	},
): Promise<Result<boolean, ServiceError>> {
	await db.insert(action).values({
		owner_id,
		type,
		description,
		data: { task_id, project_id: project_id ?? undefined, title },
		channel,
	});
	return ok(true);
}

export async function getUpsertedTaskMap(
	db: Database,
	codebase_items: UpdateData[],
): Promise<Result<Map<string, string>, ServiceError>> {
	const result = new Map<string, string>();
	if (codebase_items.length === 0) return ok(result);

	const item_ids = codebase_items.map((item) => item.id);
	const existing_tasks = await batchedQuery(
		item_ids,
		(condition) => db.select().from(task).where(condition),
		task.codebase_task_id,
	);

	for (const t of existing_tasks) {
		if (t.codebase_task_id) {
			result.set(t.codebase_task_id, t.id);
		}
	}

	return ok(result);
}

/**
 * AD-25 (task 6.5) — the tag diff for one task, with provenance. Newly
 * linked tags carry `added_via` from the writer's channel; an untouched
 * existing tag keeps its original `added_via` (a user re-saving the task
 * for another reason must NOT re-bless an api-added `inbox:auto` — the
 * server's autonomy decision reads user-channel tags only).
 */
async function upsertTaskTags(db: Database, task_id: string, tags: string[], added_via: "user" | "api"): Promise<void> {
	const current_result = await getTaskTags(db, task_id);
	const current = current_result.ok ? current_result.value.map((c) => c.id) : [];

	const create = tags.filter((tag_id) => !current.includes(tag_id));
	const delete_tags = current.filter((id) => !tags.includes(id));

	if (delete_tags.length > 0) {
		// inarray-small: the tag diff of ONE task (tags per task is a UI-bounded handful)
		await db.delete(task_tag).where(and(eq(task_tag.task_id, task_id), inArray(task_tag.tag_id, delete_tags)));
	}

	if (create.length > 0) {
		const insert_tags = create.map((t) => ({ task_id, tag_id: t, added_via }));
		await db.insert(task_tag).values(insert_tags);
	}

	await db
		.update(task_tag)
		.set({ updated_at: sql`CURRENT_TIMESTAMP` })
		.where(eq(task_tag.task_id, task_id));
}

export async function upsertTask(
	db: Database,
	data: UpsertTodo,
	tags: UpsertTag[],
	owner_id: string,
	auth_channel: "user" | "api" = "user",
	app_slug: string | null = null,
): Promise<Result<Task | null, ServiceError | GraphConflictError>> {
	const previous_result = data.id ? await getTask(db, data.id, null, { include_deleted: true }) : null;
	if (previous_result && !previous_result.ok) return previous_result;
	const previous = previous_result?.value?.task ?? null;

	if (data.owner_id && data.owner_id !== owner_id) {
		return err({ kind: "forbidden", reason: "owner_id mismatch" });
	}

	if (previous && previous.owner_id !== owner_id) {
		return err({ kind: "forbidden", reason: "User does not own this task" });
	}

	// The insert path's onConflictDoUpdate would otherwise write over the dead row.
	if (previous?.deleted) return errors.notFound("task", previous.id);

	if (auth_channel === "api" && previous?.protected && !data.force) {
		return err({
			kind: "protected",
			entity_id: previous.id,
			message: `Task ${previous.id} is protected. Pass force=true to override.`,
			modified_by: previous.modified_by,
			modified_at: previous.updated_at,
		});
	}

	const summary_error = summary_violation(data.summary, previous?.summary);
	if (summary_error) return err({ kind: "bad_request", message: summary_error });

	// progress→COMPLETED is engine-owned (task A2.2, "single completion
	// entrypoint") — this write never sets progress/completed_via itself
	// when fresh_complete; it writes every OTHER field, then delegates the
	// actual transition (+ cascade + outbox events) to SqlCompletionEngine
	// below. `rev` is untouched by this legacy (non-OCC) path either way, so
	// `new_todo.rev` read after this write is still the correct base_rev.
	// Computed here, above the pre-write guards, which need it.
	const fresh_complete = data.progress === "COMPLETED" && previous?.progress !== "COMPLETED";

	// devpad-inbox (task 1.4, AD-6) — an ACTIVE GitHub mirror owns title and
	// description. Unlike `protected` above, `force` does NOT override this:
	// the guard is per-field ownership, not edit protection, and only the
	// mirror writer (`writer:"github"`, unreachable from HTTP) passes it.
	// Note the fresh-complete path (progress:"COMPLETED") is NOT guarded here —
	// its completion routes through SqlCompletionEngine below, whose own SQL
	// guard rejects mirrored tasks.
	if (previous) {
		const owned_check = await check_owned_fields(
			db,
			previous.id,
			GITHUB_OWNED_TASK_FIELDS.filter((field) => data[field] !== undefined && data[field] !== previous[field]),
			auth_channel,
		);
		if (!owned_check.ok) return owned_check;

		// H1 hotfix — a kind change into or out of HUMAN_ONLY_KINDS is
		// user-channel-only, and it must fail BEFORE any field write:
		// `fields` (which carries `kind`) goes into the UPDATE below, and the
		// fresh-complete path then delegates to SqlCompletionEngine, whose
		// human-only guard reads the row's POST-write kind — one api-channel
		// request could otherwise rewrite the kind and complete in one call.
		const kind_change = check_human_kind_change(previous.id, previous.kind, data.kind, auth_channel);
		if (!kind_change.ok) return kind_change;

		// Same hole, kind-change-free variant: the completion guard must be
		// evaluated against the PRE-write kind, so completing a human-only
		// task on the api channel is rejected atomically (no partial field
		// write) instead of after the engine's post-write 0-row diagnostic.
		if (fresh_complete && auth_channel !== "user" && is_human_only_kind(previous.kind)) {
			return errors.approvalChannel(
				previous.id,
				`Task ${previous.id} is a ${previous.kind} task — only a human (auth_channel=user) may complete it`,
			);
		}

		if (fresh_complete) {
			const signoff_check = await check_pending_signoff(db, previous.id);
			if (!signoff_check.ok) return signoff_check;
		}
	}

	if (data.goal_id) {
		const { getGoal } = await import("./goals.js");
		const goal_result = await getGoal(db, data.goal_id);
		if (!goal_result.ok || !goal_result.value) {
			return err({ kind: "bad_request", message: `Goal with id ${data.goal_id} does not exist` });
		}

		const task_project_id = data.project_id ?? previous?.project_id;
		const { getMilestone } = await import("./milestones.js");
		const milestone_result = await getMilestone(db, goal_result.value.milestone_id);
		if (!milestone_result.ok || !milestone_result.value) {
			return err({ kind: "bad_request", message: `Milestone for goal ${data.goal_id} does not exist` });
		}
		if (milestone_result.value.project_id !== task_project_id) {
			return err({ kind: "bad_request", message: `Goal ${data.goal_id} belongs to different project than task` });
		}
	}

	let tag_ids: string[] = [];
	if (tags.length > 0) {
		const results = await Promise.all(tags.map((t) => upsertTag(db, t)));
		const failed = results.find((r) => !r.ok);
		if (failed) return err(failed.error);
		tag_ids = results.filter((r) => r.ok).map((r) => r.value);
	}

	const exists = !!previous;
	const project_id = data.project_id ?? previous?.project_id ?? null;

	const { id: raw_id, force: _force, ...fields } = data;
	// v2.4 (task A5.2) — `goal_id` becomes a `parent_id` alias at this service
	// boundary: setting it also makes the task a real graph child of the
	// goal-kind task node (so rollups/bubbling see it), unless the caller
	// already set `parent_id` explicitly (which always wins). The physical
	// `goal_id` column is still written (below, via the `fields` spread) for
	// byte-for-byte read compat with existing consumers of `task.goal_id`.
	if (!Object.hasOwn(fields, "parent_id")) {
		if (data.goal_id) {
			fields.parent_id = data.goal_id;
		} else if (
			Object.hasOwn(data, "goal_id") &&
			data.goal_id == null &&
			previous &&
			previous.parent_id === previous.goal_id
		) {
			fields.parent_id = null;
		}
	}
	if (fields.goal_id) fields.goal_id = await legacy_goal_id(db, fields.goal_id);
	// A new child under a deleted task would be unreachable in every tree read.
	if (fields.parent_id && fields.parent_id !== previous?.parent_id) {
		const new_parent = await get_task_row(db, fields.parent_id);
		if (new_parent?.deleted) return err({ kind: "bad_request", message: `Parent task ${new_parent.id} is deleted` });
	}
	const id = raw_id === "" || raw_id == null ? undefined : raw_id;
	const protection = auth_channel === "user" ? { protected: true } : data.force ? { protected: false } : {};
	const provenance = exists
		? { modified_by: auth_channel, ...protection }
		: { created_by: auth_channel, modified_by: auth_channel };
	const upsert = { ...fields, ...(id ? { id } : {}), updated_at: new Date().toISOString(), owner_id, ...provenance };

	// progress→COMPLETED is engine-owned (task A2.2) — see the fresh_complete
	// computation above the pre-write guards.
	const changed_fields = Object.keys(fields).filter(
		(key) => (fields as Record<string, unknown>)[key] !== undefined && !(fresh_complete && key === "progress"),
	);
	const { progress: _progress_via_engine, ...upsert_sans_progress } = upsert;
	const write_payload = fresh_complete ? upsert_sans_progress : upsert;

	const target_parent = !exists && data.parent_id ? await get_task_row(db, data.parent_id) : null;
	const old_parent_id = previous?.parent_id ?? null;
	const parent_changed = exists && Object.hasOwn(fields, "parent_id") && fields.parent_id !== old_parent_id;

	const write_result = await write_with_event(
		db,
		async (): Promise<Result<Task["task"] | null, ServiceError>> => {
			if (exists && id) {
				const update_result = await db.update(task).set(write_payload).where(eq(task.id, id)).returning();
				if (update_result.length === 0) return ok(null);
				if (parent_changed) {
					const old_chain_result = await refresh_rollup_chain(db, old_parent_id);
					if (!old_chain_result.ok) return old_chain_result;
					const new_chain_result = await refresh_rollup_chain(db, update_result[0].parent_id);
					if (!new_chain_result.ok) return new_chain_result;
				}
				return ok(update_result[0]);
			}
			// `upsert_todo.title` is optional for PATCH-style updates, but a
			// fresh INSERT has no row to inherit it from — the title column
			// is NOT NULL. Surface that as a typed bad_request instead of a
			// driver-level constraint failure.
			const { title, ...insert_rest } = write_payload;
			if (title == null) {
				return err({ kind: "bad_request", message: "Task title is required when creating a task" });
			}
			const insert_result = await db
				.insert(task)
				.values({ ...insert_rest, title })
				.onConflictDoUpdate({ target: [task.id], set: write_payload })
				.returning();
			if (insert_result.length === 0) return ok(null);
			const rollup_result = await refresh_rollup_chain(db, insert_result[0].parent_id);
			if (!rollup_result.ok) return rollup_result;
			return ok(insert_result[0]);
		},
		(row) => {
			if (!row) return null;
			const events: EmitEventInput[] = [];
			if (!exists) {
				events.push({
					kind: "task.created",
					subject_id: row.id,
					project_id: row.project_id,
					actor: auth_channel,
					payload: { kind: "task.created", title: row.title },
				});
				if (target_parent && target_parent.completed_via === "policy" && !fresh_complete) {
					events.push({
						kind: "node.completion_stale",
						subject_id: target_parent.id,
						project_id: target_parent.project_id,
						actor: "policy",
						payload: { kind: "node.completion_stale", child_id: row.id },
					});
				}
				return events;
			}
			if (changed_fields.length > 0) {
				events.push({
					kind: "task.updated",
					subject_id: row.id,
					project_id: row.project_id,
					actor: auth_channel,
					payload: { kind: "task.updated", fields: changed_fields },
				});
			}
			return events;
		},
	);
	if (!write_result.ok) return write_result;
	if (!write_result.value) return err({ kind: "db_error", message: "Task upsert failed" });

	const new_todo = write_result.value;

	if (fresh_complete) {
		const engine = new SqlCompletionEngine(db);
		const complete_result = await engine.complete(new_todo.id, auth_channel, new_todo.rev);
		if (!complete_result.ok) return complete_result;
	}

	const action_type: ActionType = !exists ? "CREATE_TASK" : "UPDATE_TASK";
	const action_desc = !exists ? "Created task" : fresh_complete ? "Completed task" : "Updated task";

	const action_result = await addTaskAction(db, {
		owner_id,
		task_id: new_todo.id,
		title: new_todo.title,
		type: action_type,
		description: action_desc,
		project_id,
		channel: auth_channel,
	});
	if (!action_result.ok) return action_result;

	if (tag_ids.length > 0) {
		await upsertTaskTags(db, new_todo.id, tag_ids, auth_channel);
	}

	return getTask(db, new_todo.id, app_slug);
}
