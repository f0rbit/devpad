import { beforeEach, describe, expect, test } from "bun:test";
import type { Task, User } from "@devpad/schema";
import { task_event, task_rollup } from "@devpad/schema/database/schema";
import type { Database } from "@devpad/schema/database/types";
import { eq } from "drizzle-orm";
import { getTaskHistory } from "../../../action.js";
import { delete_task, getProjectTasks, getTask, upsertTask } from "../../../tasks.js";
import { apply } from "../../apply.js";
import { add_link, ready, subtree } from "../../graph.js";
import { refresh_rollup_chain } from "../../rollup.js";
import { create_test_db, seed_project, seed_task, seed_user } from "./helpers.js";

let db: Database;
let owner: User;
let project_id: string;

beforeEach(async () => {
	db = create_test_db();
	owner = await seed_user(db);
	project_id = (await seed_project(db, owner.id)).id;
});

const seed = (overrides: Partial<Task> = {}) => seed_task(db, owner.id, { project_id, ...overrides });

const ready_ids = async () => {
	const result = await ready(db, { owner_id: owner.id, limit: 50 });
	if (!result.ok) throw new Error(result.error.kind);
	return result.value.items.map((t) => t.id);
};

const error_of = async (id: string, channel: "user" | "api", force = false) => {
	const result = await delete_task(db, id, owner.id, channel, force);
	return result.ok ? null : result.error;
};

describe("delete_task", () => {
	test("hides the task from get, list, ready and tree", async () => {
		const parent = await seed();
		const child = await seed({ parent_id: parent.id });

		expect((await delete_task(db, child.id, owner.id, "api")).ok).toBe(true);

		expect(await getTask(db, child.id)).toEqual({ ok: true, value: null });
		const listed = await getProjectTasks(db, project_id);
		expect(listed.ok && listed.value.map((t) => t.task.id)).toEqual([parent.id]);
		expect(await ready_ids()).toEqual([parent.id]);
		expect(await subtree(db, parent.id)).toEqual({ ok: true, value: [] });
	});

	test("refreshes the parent rollup and writes one event", async () => {
		const parent = await seed();
		const child = await seed({ parent_id: parent.id });
		await refresh_rollup_chain(db, parent.id);

		await delete_task(db, child.id, owner.id, "api");

		const rollup = await db.select().from(task_rollup).where(eq(task_rollup.task_id, parent.id));
		expect(rollup.at(0)?.direct_total).toBe(0);
		const events = await db.select().from(task_event).where(eq(task_event.subject_id, child.id));
		expect(events.map((e) => [e.kind, e.actor, e.payload])).toEqual([
			["task.updated", "api", { kind: "task.updated", fields: ["deleted"] }],
		]);
	});

	test("refuses a task with live children, naming the count", async () => {
		const parent = await seed();
		await seed({ parent_id: parent.id });
		await seed({ parent_id: parent.id });
		await seed({ parent_id: parent.id, deleted: true });

		expect(await error_of(parent.id, "user")).toMatchObject({ kind: "conflict", reason: "has_children", count: 2 });
	});

	test("protected needs force on the api channel only", async () => {
		const first = await seed();
		await upsertTask(db, { id: first.id, owner_id: owner.id, title: "edited" }, [], owner.id, "user");

		expect((await error_of(first.id, "api"))?.kind).toBe("protected");
		expect(await error_of(first.id, "api", true)).toBeNull();
	});

	test("human-only kinds are deletable by a human only, even with force", async () => {
		for (const kind of ["approval", "human"] as const) {
			const row = await seed({ kind });
			expect((await error_of(row.id, "api", true))?.kind).toBe("approval_channel");
			expect(await error_of(row.id, "user")).toBeNull();
		}
	});

	test("milestone and goal rows are not deletable here", async () => {
		for (const kind of ["milestone", "goal"] as const) {
			const row = await seed({ kind });
			expect((await error_of(row.id, "user"))?.kind).toBe("bad_request");
		}
	});

	test("missing, foreign and already deleted are all not_found", async () => {
		const other = await seed_user(db);
		const theirs = await seed_task(db, other.id);
		const gone = await seed({ deleted: true });

		for (const id of ["task_missing", theirs.id, gone.id]) {
			expect((await error_of(id, "user"))?.kind).toBe("not_found");
		}
	});

	test("a deleted blocker unblocks its dependants", async () => {
		const blocker = await seed();
		const blocked = await seed();
		await add_link(db, { src_id: blocker.id, dst_id: blocked.id, kind: "blocks" });
		expect(await ready_ids()).not.toContain(blocked.id);

		await delete_task(db, blocker.id, owner.id, "api");

		expect(await ready_ids()).toEqual([blocked.id]);
	});

	test("an update on a deleted id is not_found and writes nothing", async () => {
		const row = await seed({ deleted: true });

		const result = await upsertTask(db, { id: row.id, owner_id: owner.id, title: "revived" }, [], owner.id);

		expect(result.ok ? null : result.error.kind).toBe("not_found");
		expect(await db.select().from(task_event)).toHaveLength(0);
	});

	test("a deleted task takes no new children", async () => {
		const gone = await seed({ deleted: true });
		const other = await seed();

		const created = await upsertTask(
			db,
			{ owner_id: owner.id, title: "orphan", project_id, parent_id: gone.id },
			[],
			owner.id,
		);
		const moved = await upsertTask(db, { id: other.id, owner_id: owner.id, parent_id: gone.id }, [], owner.id);
		const applied = await apply(
			db,
			{ idempotency_key: "orphan", ops: [{ op: "create", data: { title: "orphan", parent_id: gone.id } }] },
			{ owner_id: owner.id },
		);

		expect([created, moved].map((r) => (r.ok ? null : r.error.kind))).toEqual(["bad_request", "bad_request"]);
		expect(applied.ok).toBe(false);
	});

	test("history stays readable after the delete", async () => {
		const row = await seed();
		await delete_task(db, row.id, owner.id, "api");

		const history = await getTaskHistory(db, row.id);

		expect(history.ok && history.value.map((a) => a.type)).toEqual(["DELETE_TASK"]);
	});
});
