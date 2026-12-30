import type { ApplyOp, ApplyRequest, UpsertTodo } from "@devpad/schema";
import { apply_log_response, type ApplyLogResponse } from "@devpad/schema/validation";
import type { Database } from "@devpad/schema/database/types";
import { err, ok, type Result } from "@f0rbit/corpus";
import { sql } from "drizzle-orm";
import type { DatabaseError } from "../errors.js";
import { errors, type ServiceError } from "../errors.js";
import { run_atomic } from "./atomic.js";
import { legacy_goal_id } from "./legacy-goal.js";
import { SqlCompletionEngine } from "./completion.js";
import { add_link, claim, type GraphError, get_task_row, remove_link, set_parent } from "./graph.js";
import { type EmitEventInput, write_with_event } from "./outbox.js";
import { GITHUB_OWNED_TASK_FIELDS, HUMAN_ONLY_KINDS, summary_violation } from "@devpad/schema";
import { check_owned_fields } from "./ownership.js";
import { check_human_kind_change } from "./human-kind.js";
import { refresh_rollup_chain } from "./rollup.js";

export type ApplyOpResult = ApplyLogResponse["results"][number];
export type ApplyResponse = ApplyLogResponse;
export type ApplyOpFailedError = { kind: "apply_op_failed"; op_index: number; error: GraphError };
export type ApplyError = ServiceError | GraphError | ApplyOpFailedError;

/** `$0`, `$1`, … resolve to the id the create-op at that index produced. */
function resolve_handle(value: string | null, handles: Map<string, string>): string | null {
	if (value == null) return null;
	return handles.get(value) ?? value;
}

/** Same resolution, typed for a field that's never null in the first place. */
function resolve_required_handle(value: string, handles: Map<string, string>): string {
	return handles.get(value) ?? value;
}

/** Every `create` op's id is pre-assigned before any op runs — this is an internal invariant, not user input. */
function handle_for_create_op(handles: Map<string, string>, index: number): string {
	const id = handles.get(`$${String(index)}`);
	if (!id) throw new Error(`apply: missing pre-assigned id for create op at index ${String(index)}`);
	return id;
}

async function insert_task_row(
	db: Database,
	id: string,
	data: UpsertTodo,
	owner_id: string,
): Promise<Result<void, ServiceError>> {
	// Human-only kinds are human-only completable (task A4.3, generalised by
	// devpad-inbox task 2.3 / AD-12 to HUMAN_ONLY_KINDS). This raw INSERT is
	// the one create path that bypasses `SqlCompletionEngine` entirely
	// (unlike `upsertTask`, which always routes a fresh-complete through the
	// engine) — without this check, `apply`'s `create` op would let an
	// api-channel caller create an already-COMPLETED human-only task
	// directly, sidestepping the engine's own guard.
	const kind = data.kind;
	if (kind !== undefined && HUMAN_ONLY_KINDS.some((k) => k === kind) && data.progress === "COMPLETED") {
		return errors.approvalChannel(
			id,
			`Task ${id} is a ${kind} task — only a human (auth_channel=user) may complete it`,
		);
	}

	const target_parent = data.parent_id ? await get_task_row(db, data.parent_id) : null;
	if (target_parent?.deleted) return errors.badRequest(`Parent task ${target_parent.id} is deleted`);
	const goal_id = await legacy_goal_id(db, data.goal_id);

	return write_with_event(
		db,
		async (): Promise<Result<void, ServiceError>> => {
			const now = new Date().toISOString();
			await db.run(sql`
				INSERT INTO task (
					id, owner_id, title, progress, visibility, priority, parent_id, rank, rev,
					kind, completion_policy, project_id, goal_id, description, start_time, end_time, summary,
					created_at, updated_at, deleted, created_by, modified_by, protected
				) VALUES (
					${id}, ${owner_id}, ${data.title ?? "Untitled"}, ${data.progress ?? "UNSTARTED"}, ${data.visibility ?? "PRIVATE"}, ${data.priority ?? "LOW"}, ${data.parent_id ?? null}, ${data.rank ?? ""}, 0,
					${data.kind ?? "task"}, ${data.completion_policy ?? "manual"}, ${data.project_id ?? null}, ${goal_id}, ${data.description ?? null}, ${data.start_time ?? null}, ${data.end_time ?? null}, ${data.summary ?? null},
					${now}, ${now}, 0, 'api', 'api', 0
				)
			`);
			const rollup_result = await refresh_rollup_chain(db, data.parent_id ?? null);
			if (!rollup_result.ok) return rollup_result;
			return ok(undefined);
		},
		() => {
			const events: EmitEventInput[] = [
				{
					kind: "task.created",
					subject_id: id,
					project_id: data.project_id ?? null,
					actor: "api",
					payload: { kind: "task.created", title: data.title ?? "Untitled" },
				},
			];
			if (target_parent && target_parent.completed_via === "policy" && (data.progress ?? "UNSTARTED") !== "COMPLETED") {
				events.push({
					kind: "node.completion_stale",
					subject_id: target_parent.id,
					project_id: target_parent.project_id,
					actor: "policy",
					payload: { kind: "node.completion_stale", child_id: id },
				});
			}
			return events;
		},
	);
}

async function update_task_row(
	db: Database,
	id: string,
	base_rev: number,
	data: Partial<UpsertTodo>,
): Promise<Result<void, GraphError>> {
	const current = await get_task_row(db, id);
	if (!current || current.deleted) return errors.notFound("task", id);
	if (current.rev !== base_rev) {
		return err({ kind: "graph_conflict", message: `Task ${id} was modified concurrently`, current });
	}

	// devpad-inbox (task 1.4, AD-6) — apply is api-channel (its events carry
	// actor "api"), and `force` does not exist on apply ops: an ACTIVE
	// GitHub mirror's title/description simply cannot be written here.
	const owned_check = await check_owned_fields(
		db,
		id,
		GITHUB_OWNED_TASK_FIELDS.filter((field) => data[field] !== undefined),
		"api",
	);
	if (!owned_check.ok) return owned_check;

	// H1 hotfix — apply runs on the api channel only, and a kind change into
	// or out of HUMAN_ONLY_KINDS is user-channel-only. This op's UPDATE
	// statement doesn't write `kind` (it is silently ignored), but a
	// supplied change must fail loudly rather than no-op — the caller may
	// believe the row is now a plain task.
	const kind_change = check_human_kind_change(id, current.kind, data.kind, "api");
	if (!kind_change.ok) return kind_change;

	const attempt = await write_with_event(
		db,
		async (): Promise<Result<{ id: string } | null, DatabaseError>> => {
			const rows = await db.all<{ id: string }>(sql`
				UPDATE task SET
					title = ${data.title ?? current.title},
					description = ${data.description ?? current.description},
					summary = ${data.summary ?? current.summary},
					priority = ${data.priority ?? current.priority},
					visibility = ${data.visibility ?? current.visibility},
					rev = rev + 1,
					updated_at = CURRENT_TIMESTAMP
				WHERE id = ${id} AND rev = ${base_rev} AND deleted = 0
				RETURNING id
			`);
			return ok(rows.length === 1 ? rows[0] : null);
		},
		(updated) =>
			updated && {
				kind: "task.updated",
				subject_id: id,
				project_id: current.project_id,
				actor: "api",
				payload: { kind: "task.updated", fields: Object.keys(data) },
			},
	);
	if (!attempt.ok) return attempt;
	if (!attempt.value) return err({ kind: "graph_conflict", message: `Task ${id} was modified concurrently`, current });
	return ok(undefined);
}

/** Delegates to the single completion entrypoint (task A2.6) — the same engine the /done route and upsertTask use. */
async function complete_task_row(db: Database, id: string, base_rev: number): Promise<Result<void, GraphError>> {
	const engine = new SqlCompletionEngine(db);
	const result = await engine.complete(id, "api", base_rev);
	if (!result.ok) return result;
	return ok(undefined);
}

async function execute_op(
	db: Database,
	op: ApplyOp,
	index: number,
	owner_id: string,
	handles: Map<string, string>,
): Promise<Result<ApplyOpResult, GraphError>> {
	switch (op.op) {
		case "create": {
			const id = handle_for_create_op(handles, index);
			const data: UpsertTodo = { ...op.data, parent_id: resolve_handle(op.data.parent_id ?? null, handles) };
			const insert_result = await insert_task_row(db, id, data, owner_id);
			return insert_result.ok ? ok({ op: op.op, id }) : insert_result;
		}
		case "update": {
			const id = resolve_required_handle(op.id, handles);
			const result = await update_task_row(db, id, op.base_rev, op.data);
			return result.ok ? ok({ op: op.op, id }) : result;
		}
		case "reparent": {
			const id = resolve_required_handle(op.id, handles);
			const parent_id = resolve_handle(op.parent_id, handles);
			const result = await set_parent(db, { id, parent_id, rank: "i0", base_rev: op.base_rev });
			return result.ok ? ok({ op: op.op, id }) : result;
		}
		case "link": {
			const src_id = resolve_required_handle(op.link.src_id, handles);
			const dst_id = resolve_handle(op.link.dst_id ?? null, handles);
			const result = await add_link(db, { ...op.link, src_id, dst_id });
			return result.ok ? ok({ op: op.op, id: result.value.id }) : result;
		}
		case "unlink": {
			const id = resolve_required_handle(op.id, handles);
			const result = await remove_link(db, id);
			return result.ok ? ok({ op: op.op, id }) : result;
		}
		case "claim": {
			const id = resolve_required_handle(op.id, handles);
			const result = await claim(db, { id, actor: op.actor, base_rev: op.base_rev });
			return result.ok ? ok({ op: op.op, id }) : result;
		}
		case "complete": {
			const id = resolve_required_handle(op.id, handles);
			const result = await complete_task_row(db, id, op.base_rev);
			return result.ok ? ok({ op: op.op, id }) : result;
		}
	}
}

/**
 * The summary word limit, checked for the whole batch before any op runs:
 * D1 has no rollback, so a mid-batch refusal would leave earlier ops written.
 */
async function check_summaries(db: Database, ops: ApplyOp[]): Promise<Result<void, ApplyOpFailedError>> {
	for (const [op_index, op] of ops.entries()) {
		if (op.op !== "create" && op.op !== "update") continue;
		if (summary_violation(op.data.summary) === null) continue;
		const current = op.op === "update" ? await get_task_row(db, op.id) : null;
		const message = summary_violation(op.data.summary, current?.summary);
		if (message) return err({ kind: "apply_op_failed", op_index, error: { kind: "bad_request", message } });
	}
	return ok(undefined);
}

/**
 * Batch apply (task A1.4). `ops` are executed in order, atomically — any op
 * failure aborts the whole batch (including previously-applied ops in this
 * same call). `$0`/`$1`… temp handles let a `create` op earlier in the batch
 * be referenced (as a parent, link endpoint, or claim/complete target) by a
 * later op, so one call can create a whole subtree. Replaying the same
 * `idempotency_key` for the same owner returns the stored response verbatim
 * without re-executing anything.
 */
export async function apply(
	db: Database,
	input: ApplyRequest,
	ctx: { owner_id: string },
): Promise<Result<ApplyResponse, ApplyError>> {
	const existing = await db.all<{ response: string }>(
		sql`SELECT response FROM apply_log WHERE idempotency_key = ${input.idempotency_key} AND owner_id = ${ctx.owner_id} LIMIT 1`,
	);
	if (existing.length > 0) {
		return ok(apply_log_response.parse(JSON.parse(existing[0].response)));
	}

	const summaries = await check_summaries(db, input.ops);
	if (!summaries.ok) return summaries;

	const handles = new Map<string, string>();
	input.ops.forEach((op, i) => {
		if (op.op !== "create") return;
		const id = `task_${crypto.randomUUID()}`;
		handles.set(`$${String(i)}`, id);
		if (op.handle) handles.set(op.handle, id);
	});

	return run_atomic(db, async (): Promise<Result<ApplyResponse, ApplyError>> => {
		const results: ApplyOpResult[] = [];
		for (const [i, op] of input.ops.entries()) {
			const outcome = await execute_op(db, op, i, ctx.owner_id, handles);
			if (!outcome.ok) return err({ kind: "apply_op_failed", op_index: i, error: outcome.error });
			results.push(outcome.value);
		}

		const response: ApplyResponse = { idempotency_key: input.idempotency_key, results };
		await db.run(sql`
			INSERT INTO apply_log (idempotency_key, owner_id, response, created_at)
			VALUES (${input.idempotency_key}, ${ctx.owner_id}, ${JSON.stringify(response)}, CURRENT_TIMESTAMP)
		`);
		return ok(response);
	});
}
