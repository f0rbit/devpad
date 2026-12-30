import type { ScanDiffProposal, ScanDiffResult, TodoUpdate, TrackerResult, UpsertTodo } from "@devpad/schema";
import { scan_diff_results_stored, scan_parsed_tasks_stored } from "@devpad/schema/validation";
import {
	action,
	codebase_tasks,
	HUMAN_ONLY_KINDS,
	project,
	task,
	task_issue,
	todo_updates,
	tracker_result,
} from "@devpad/schema/database/schema";
import type { Database } from "@devpad/schema/database/types";
import { err, ok, type Result } from "@f0rbit/corpus";
import { and, asc, desc, eq, notInArray, sql } from "drizzle-orm";
import { parseContextToArray } from "../utils/context-parser.js";
import type { ServiceError } from "./errors.js";
import { add_link, set_parent } from "./graph/graph.js";
import { rank_between } from "./graph/rank.js";
import { no_pending_signoff } from "./graph/signoff-guard.js";
import { getProjectConfig } from "./projects.js";
import { type DiffResult, generateDiff, type ParsedTask, scanGitHubRepo } from "./scanner/index.js";

/**
 * v2.4 (task A5.4) — scanner ⇄ graph reconciliation, v1 heuristic: the open
 * (not deleted, not completed) task whose linked `codebase_task` shares the
 * new item's file. No match falls back to project root (the pre-A5.4
 * behavior) with no `discovered_from` edge.
 */
async function proposeParent(db: Database, project_id: string, file: string): Promise<ScanDiffProposal> {
	const rows = await db.all<{ id: string }>(sql`
		SELECT t.id FROM task t
		JOIN codebase_tasks ct ON ct.id = t.codebase_task_id
		WHERE t.project_id = ${project_id} AND t.deleted = 0 AND t.progress != 'COMPLETED' AND ct.file = ${file}
		ORDER BY t.updated_at DESC
		LIMIT 1
	`);
	if (rows.length === 0) return { parent_id: null, proposing_task_id: null };
	const match = rows[0];
	return { parent_id: match.id, proposing_task_id: match.id };
}

export async function* initiateScan(
	db: Database,
	project_id: string,
	user_id: string,
	access_token: string,
): AsyncGenerator<string> {
	yield "starting\n";

	const project_query = await db
		.select()
		.from(project)
		.where(and(eq(project.id, project_id), eq(project.owner_id, user_id)));

	if (project_query.length !== 1) {
		yield "error: project not found or access denied\n";
		return;
	}

	const project_data = project_query[0];

	if (!project_data.repo_url) {
		yield "error: project not linked to repository\n";
		return;
	}

	yield "loading config\n";
	const config_result = await getProjectConfig(db, project_id);
	if (!config_result.ok) {
		const config_err = config_result.error;
		const error_msg = config_err.kind === "not_found" ? "project not found" : (config_err.message ?? config_err.kind);
		yield `error: ${error_msg}\n`;
		return;
	}

	const { config, scan_branch } = config_result.value;

	const slices = project_data.repo_url.split("/");
	const repo = slices.at(-1);
	const owner = slices.at(-2);

	if (!owner || !repo) {
		yield "error: could not parse repo url\n";
		return;
	}

	yield "scanning repo\n";
	const scan_config = {
		tags: config.tags,
		ignore: config.ignore,
	};

	const scan_result = await scanGitHubRepo(owner, repo, scan_branch || "main", access_token, scan_config);

	if (!scan_result.ok) {
		const scan_err = scan_result.error;
		const msg = scan_err.kind === "rate_limited" ? "rate limited" : scan_err.message;
		yield `error: scan failed - ${msg}\n`;
		return;
	}

	const parsed_tasks = scan_result.value;

	yield "saving scan\n";
	const new_tracker = await db
		.insert(tracker_result)
		.values({
			project_id,
			data: parsed_tasks,
		})
		.returning();

	if (new_tracker.length !== 1) {
		yield "error: failed to save scan results\n";
		return;
	}

	yield "finding existing scan\n";
	const new_id = new_tracker[0].id;
	const old_result = await db
		.select()
		.from(tracker_result)
		.where(and(eq(tracker_result.project_id, project_id), eq(tracker_result.accepted, true)))
		.orderBy(desc(tracker_result.created_at))
		.limit(1);

	let old_tasks: ParsedTask[] = [];
	if (old_result.length === 1) {
		const existing = await db.select().from(codebase_tasks).where(eq(codebase_tasks.recent_scan_id, old_result[0].id));

		old_tasks = existing.map((item) => ({
			id: item.id,
			file: item.file || "",
			line: item.line || 0,
			tag: item.type || "todo",
			text: item.text || "",
			context: parseContextToArray(item.context),
		}));
	}

	yield "running diff\n";
	const diff_results = generateDiff(old_tasks, parsed_tasks);

	yield "proposing placement\n";
	const diff_results_with_proposals: DiffResult[] = [];
	for (const item of diff_results) {
		if (item.type !== "NEW" || !item.data.new) {
			diff_results_with_proposals.push(item);
			continue;
		}
		const proposal = await proposeParent(db, project_id, item.data.new.file);
		diff_results_with_proposals.push({ ...item, proposal });
	}

	yield "saving update\n";
	await db
		.update(todo_updates)
		.set({ status: "IGNORED" })
		.where(and(eq(todo_updates.project_id, project_id), eq(todo_updates.status, "PENDING")));

	await db.insert(todo_updates).values({
		project_id,
		new_id,
		old_id: old_result[0]?.id ?? null,
		data: diff_results_with_proposals,
	});

	yield "done\n";
}

function createCodebaseTaskValues(update_item: ScanDiffResult, new_id: number) {
	const new_text = update_item.data.new?.text || "";
	return {
		id: update_item.id,
		text: new_text,
		line: update_item.data.new?.line || 0,
		file: update_item.data.new?.file || "unknown",
		type: update_item.tag || "todo",
		context: update_item.data.new?.context ?? null,
		recent_scan_id: new_id,
		updated_at: new Date().toISOString(),
	};
}

async function upsertCodebaseTask(db: Database, update_item: ScanDiffResult, new_id: number): Promise<void> {
	const values = createCodebaseTaskValues(update_item, new_id);
	await db
		.insert(codebase_tasks)
		.values(values)
		.onConflictDoUpdate({ target: [codebase_tasks.id], set: values });
}

async function handleCreateAction(
	db: Database,
	update_item: ScanDiffResult,
	titles: Record<string, string>,
	user_id: string,
	project_id: string,
	new_id: number,
): Promise<void> {
	const title = titles[update_item.id] || update_item.data.new?.text || "Untitled Task";
	const new_text = update_item.data.new?.text || "";

	const new_task_data: UpsertTodo = {
		title,
		description: new_text,
		progress: "UNSTARTED",
		priority: "LOW",
		owner_id: user_id,
		project_id,
	};

	const { upsertTask } = await import("./tasks.js");
	const task_result = await upsertTask(db, new_task_data, [], user_id);
	if (!task_result.ok || !task_result.value) return;
	const new_task = task_result.value.task;

	await upsertCodebaseTask(db, update_item, new_id);
	await db.update(task).set({ codebase_task_id: update_item.id }).where(eq(task.id, new_task.id));

	// Created at project root by `upsertTask` above (unguarded insert); a
	// proposed parent is applied as a SEPARATE reparent through `set_parent`
	// so the existing cycle/depth/children-cap guards apply — a proposal that
	// would violate one is rejected, and the task simply stays at root
	// (visible, not lost) rather than failing the whole accept operation.
	const proposal = update_item.proposal;
	if (proposal?.parent_id) {
		const siblings = await db
			.select()
			.from(task)
			.where(and(eq(task.parent_id, proposal.parent_id), eq(task.deleted, false)))
			.orderBy(asc(task.rank));
		const rank = rank_between(siblings.at(-1)?.rank ?? null, null);
		const reparent_result = await set_parent(db, {
			id: new_task.id,
			parent_id: proposal.parent_id,
			rank,
			base_rev: new_task.rev,
		});
		if (reparent_result.ok && proposal.proposing_task_id) {
			const link_result = await add_link(db, {
				src_id: new_task.id,
				dst_id: proposal.proposing_task_id,
				kind: "discovered_from",
			});
			if (!link_result.ok) return;
		}
	}
}

async function processScanItem(
	db: Database,
	update_item: ScanDiffResult,
	actions_map: Record<string, string[]>,
	titles: Record<string, string>,
	user_id: string,
	project_id: string,
	new_id: number,
): Promise<void> {
	let item_action: string | null = null;
	for (const [a, item_ids] of Object.entries(actions_map)) {
		if (item_ids.includes(update_item.id)) {
			item_action = a;
			break;
		}
	}

	if (!item_action) return;

	if (item_action === "CREATE") {
		await handleCreateAction(db, update_item, titles, user_id, project_id, new_id);
		return;
	}

	if (item_action === "CONFIRM") {
		await upsertCodebaseTask(db, update_item, new_id);
		return;
	}

	if (item_action === "UNLINK") {
		const unlink_tasks = await db.select().from(task).where(eq(task.codebase_task_id, update_item.id));
		if (unlink_tasks.length > 0) {
			await db.update(task).set({ codebase_task_id: null }).where(eq(task.codebase_task_id, update_item.id));
			await db.insert(action).values({
				owner_id: user_id,
				type: "UPDATE_TASK",
				description: "Task unlinked from codebase (via scan)",
				data: { task_id: unlink_tasks[0].id, project_id },
			});
		}
		return;
	}

	if (item_action === "DELETE") {
		const delete_tasks = await db.select().from(task).where(eq(task.codebase_task_id, update_item.id));
		if (delete_tasks.length > 0) {
			await db
				.update(task)
				.set({ visibility: "DELETED", codebase_task_id: null })
				.where(eq(task.codebase_task_id, update_item.id));
			await db.insert(action).values({
				owner_id: user_id,
				type: "DELETE_TASK",
				description: "Task deleted (via scan)",
				data: { task_id: delete_tasks[0].id, project_id },
			});
		}
		return;
	}

	if (item_action === "COMPLETE") {
		const complete_tasks = await db
			.select()
			.from(task)
			.where(and(eq(task.codebase_task_id, update_item.id), scan_completable));
		if (complete_tasks.length > 0) {
			await db
				.update(task)
				.set({ progress: "COMPLETED" })
				.where(and(eq(task.codebase_task_id, update_item.id), scan_completable));
			await db.insert(action).values({
				owner_id: user_id,
				type: "UPDATE_TASK",
				description: "Task completed (via scan)",
				data: { task_id: complete_tasks[0].id, project_id },
			});
		}
		return;
	}
}

/**
 * The scan-accept COMPLETE action writes `progress = "COMPLETED"` directly
 * by `codebase_task_id`, outside the completion engine (whose SQL guards
 * would route through cascades, outbox events and per-row OCC). The one
 * invariant that MUST hold even on this legacy path is the engine's own
 * human-only + mirror rule: a scan can never flip a `kind:"human"` /
 * `kind:"approval"` task, or complete a task whose completion is owned by
 * an ACTIVE GitHub mirror (completion requires the `github` actor), nor
 * one with a pending signoff. The guard is one WHERE clause instead of an engine reroute because the
 * engine's cascade/event semantics are a behavior change beyond this
 * hardening scope — and `codebase_task_id` rows are scanner-created
 * `kind:"task"` rows, so the filtered-out cases are exactly the anomalies
 * the guard exists for.
 */
const scan_completable = and(
	// inarray-small: HUMAN_ONLY_KINDS is a fixed 2-entry enum
	notInArray(task.kind, [...HUMAN_ONLY_KINDS]),
	sql`NOT EXISTS (SELECT 1 FROM ${task_issue} WHERE ${task_issue.task_id} = ${task.id} AND ${task_issue.detached_at} IS NULL)`,
	no_pending_signoff(),
);

export async function processScanResults(
	db: Database,
	project_id: string,
	user_id: string,
	update_id: number,
	actions_map: Record<string, string[]>,
	titles: Record<string, string>,
	approved: boolean,
): Promise<Result<{ success: boolean }, ServiceError>> {
	const project_query = await db
		.select()
		.from(project)
		.where(and(eq(project.id, project_id), eq(project.owner_id, user_id)));

	if (project_query.length !== 1) {
		return err({ kind: "not_found", resource: "project", id: project_id });
	}

	const update_query = await db
		.select()
		.from(todo_updates)
		.where(and(eq(todo_updates.project_id, project_id), eq(todo_updates.id, update_id)));

	if (update_query.length !== 1) {
		return err({ kind: "not_found", resource: "update", id: String(update_id) });
	}

	const update_data = update_query[0];
	const new_id = update_data.new_id;

	await db.update(tracker_result).set({ accepted: approved }).where(eq(tracker_result.id, new_id));
	await db
		.update(todo_updates)
		.set({ status: approved ? "ACCEPTED" : "REJECTED" })
		.where(eq(todo_updates.id, update_id));

	if (!approved) return ok({ success: true });

	const parsed_items = scan_diff_results_stored.safeParse(update_data.data);
	if (!parsed_items.success) {
		return err({
			kind: "store_error",
			operation: "read_todo_updates",
			message: `todo_updates ${String(update_id)} data failed schema: ${parsed_items.error.message}`,
		});
	}
	const update_items: ScanDiffResult[] = parsed_items.data;

	for (const update_item of update_items) {
		await processScanItem(db, update_item, actions_map, titles, user_id, project_id, new_id);
	}

	return ok({ success: true });
}

export async function getPendingUpdates(
	db: Database,
	project_id: string,
	user_id: string,
): Promise<Result<TodoUpdate[], ServiceError>> {
	const project_query = await db
		.select()
		.from(project)
		.where(and(eq(project.id, project_id), eq(project.owner_id, user_id)));

	if (project_query.length !== 1) {
		return err({ kind: "not_found", resource: "project", id: project_id });
	}

	const result = await db
		.select()
		.from(todo_updates)
		.where(and(eq(todo_updates.project_id, project_id), eq(todo_updates.status, "PENDING")))
		.orderBy(desc(todo_updates.created_at));

	const decoded: TodoUpdate[] = [];
	for (const row of result) {
		const item = decode_todo_update(row);
		if (!item.ok) return item;
		decoded.push(item.value);
	}
	return ok(decoded);
}

export async function getScanHistory(
	db: Database,
	project_id: string,
	user_id: string,
): Promise<Result<TrackerResult[], ServiceError>> {
	const project_query = await db
		.select()
		.from(project)
		.where(and(eq(project.id, project_id), eq(project.owner_id, user_id)));

	if (project_query.length !== 1) {
		return err({ kind: "not_found", resource: "project", id: project_id });
	}

	const result = await db
		.select()
		.from(tracker_result)
		.where(eq(tracker_result.project_id, project_id))
		.orderBy(desc(tracker_result.created_at));

	const decoded: TrackerResult[] = [];
	for (const row of result) {
		const parsed = scan_parsed_tasks_stored.safeParse(row.data);
		if (!parsed.success) {
			return err({
				kind: "store_error",
				operation: "read_tracker_result",
				message: `tracker_result ${String(row.id)} data failed schema: ${parsed.error.message}`,
			});
		}
		decoded.push({ ...row, data: parsed.data });
	}
	return ok(decoded);
}

/** Legacy rows written before the writer stopped double-encoding store a JSON string — decode before validating. */
export function decode_todo_update(row: TodoUpdate): Result<TodoUpdate, ServiceError> {
	const parsed = scan_diff_results_stored.safeParse(row.data);
	if (!parsed.success) {
		return err({
			kind: "store_error",
			operation: "read_todo_updates",
			message: `todo_updates ${String(row.id)} data failed schema: ${parsed.error.message}`,
		});
	}
	return ok({ ...row, data: parsed.data });
}
