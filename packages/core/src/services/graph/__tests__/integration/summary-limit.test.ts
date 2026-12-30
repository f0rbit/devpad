import { beforeEach, describe, expect, test } from "bun:test";
import { task } from "@devpad/schema/database/schema";
import type { Database } from "@devpad/schema/database/types";
import { eq } from "drizzle-orm";
import { upsertMilestone } from "../../../milestones.js";
import { upsertTask } from "../../../tasks.js";
import { apply } from "../../apply.js";
import { create_test_db, seed_project, seed_task, seed_user } from "./helpers.js";

const long = Array.from({ length: 34 }, (_, i) => `w${String(i)}`).join(" ");

let db: Database;
let owner_id: string;

beforeEach(async () => {
	db = create_test_db();
	owner_id = (await seed_user(db)).id;
});

const row_of = async (id: string) => (await db.select().from(task).where(eq(task.id, id))).at(0);

const seed_long = async () => {
	const seeded = await seed_task(db, owner_id, { title: "old" });
	await db.update(task).set({ summary: long }).where(eq(task.id, seeded.id));
	return seeded;
};

describe("summary limit - upsertTask", () => {
	test("an unchanged long summary does not block other edits", async () => {
		const { id } = await seed_long();
		const result = await upsertTask(db, { id, owner_id, title: "new", summary: long }, [], owner_id);
		expect(result.ok).toBe(true);
		expect((await row_of(id))?.title).toBe("new");
	});

	test("a changed long summary is refused with nothing written", async () => {
		const { id } = await seed_long();
		const result = await upsertTask(db, { id, owner_id, title: "new", summary: `${long} more` }, [], owner_id);
		expect(result.ok).toBe(false);
		expect(await row_of(id)).toMatchObject({ title: "old", summary: long });
	});

	test("a create is refused", async () => {
		const result = await upsertTask(db, { owner_id, title: "t", summary: long }, [], owner_id);
		expect(result.ok).toBe(false);
		expect(await db.select().from(task)).toHaveLength(0);
	});

	test("milestone target_version, stored in summary, is not limited", async () => {
		const project = await seed_project(db, owner_id);
		const result = await upsertMilestone(db, { name: "m", project_id: project.id, target_version: long }, owner_id);
		expect(result.ok).toBe(true);
	});
});

describe("summary limit - apply", () => {
	test("a long create later in the batch refuses the whole batch", async () => {
		const result = await apply(
			db,
			{
				idempotency_key: "summary-create",
				ops: [
					{ op: "create", data: { owner_id, title: "a" } },
					{ op: "create", data: { owner_id, title: "b", summary: long } },
				],
			},
			{ owner_id },
		);
		expect(result).toMatchObject({ ok: false, error: { kind: "apply_op_failed", op_index: 1 } });
		expect(await db.select().from(task)).toHaveLength(0);
	});

	test("an update keeps an unchanged long summary and refuses a changed one", async () => {
		const { id, rev } = await seed_long();
		const update = (key: string, summary: string) =>
			apply(
				db,
				{ idempotency_key: key, ops: [{ op: "update", id, base_rev: rev, data: { title: key, summary } }] },
				{ owner_id },
			);

		expect((await update("changed", `${long} more`)).ok).toBe(false);
		expect((await row_of(id))?.title).toBe("old");
		expect((await update("unchanged", long)).ok).toBe(true);
	});
});
