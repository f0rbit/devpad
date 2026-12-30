import { describe, expect, test } from "bun:test";
import { project, task, user } from "@devpad/schema/database/schema";
import { eq } from "drizzle-orm";
import { setupIntegration } from "../shared/base-integration-test";
import { with_test_db } from "../shared/test-db";
import { TEST_USER_ID } from "../shared/test-utils";
import { TestDataFactory } from "./factories";
import { TEST_BASE_URL } from "./setup";

const t = setupIntegration();

const create_task = async (title: string, extra: { project_id?: string; parent_id?: string } = {}) => {
	const result = await t.client.tasks.create({ title, owner_id: TEST_USER_ID, ...extra });
	if (!result.ok) throw new Error(result.error.message);
	t.cleanup.registerTask(result.value);
	return result.value;
};

describe("task delete", () => {
	test("a deleted task is gone from the list and by id", async () => {
		const created = await create_task(`delete me ${String(Date.now())}`);
		const id = created.task.id;

		const deleted = await t.client.tasks.deleteTask(id);
		expect(deleted.ok).toBe(true);

		const listed = await t.client.tasks.list();
		if (!listed.ok) throw new Error(listed.error.message);
		expect(listed.value.map((row) => row.task.id)).not.toContain(id);
		expect((await t.client.tasks.find(id)).ok).toBe(false);
		expect((await t.client.tasks.deleteTask(id)).ok).toBe(false);
	});

	test("PATCH on a deleted id fails and does not bring it back", async () => {
		const created = await create_task(`stay dead ${String(Date.now())}`);
		const id = created.task.id;
		expect((await t.client.tasks.deleteTask(id)).ok).toBe(true);

		const patched = await t.client.tasks.upsert({ id, owner_id: TEST_USER_ID, title: "revived" });

		expect(patched.ok).toBe(false);
		await with_test_db(async (db) => {
			const rows = await db.select().from(task).where(eq(task.id, id));
			expect(rows.at(0)?.deleted).toBe(true);
			expect(rows.at(0)?.title).not.toBe("revived");
		});
	});

	test("a parent with a live child is refused until the child is gone", async () => {
		const parent = await create_task(`parent ${String(Date.now())}`);
		const child = await create_task(`child ${String(Date.now())}`, { parent_id: parent.task.id });

		const refused = await t.client.tasks.deleteTask(parent.task.id);
		expect(refused.ok ? "" : refused.error.message).toContain("1 live child");

		expect((await t.client.tasks.deleteTask(child.task.id)).ok).toBe(true);
		expect((await t.client.tasks.deleteTask(parent.task.id)).ok).toBe(true);
	});

	test("a deleted project is gone from the project list", async () => {
		const result = await t.client.projects.create(TestDataFactory.createRealisticProject());
		if (!result.ok) throw new Error(result.error.message);
		t.cleanup.registerProject(result.value);

		expect((await t.client.projects.deleteProject(result.value)).ok).toBe(true);

		const listed = await t.client.projects.list();
		if (!listed.ok) throw new Error(listed.error.message);
		expect(listed.value.map((p) => p.id)).not.toContain(result.value.id);
	});

	test("another owner's task is a 404 and survives", async () => {
		const suffix = String(Date.now());
		const ids = { user: `delete-other-${suffix}`, project: `delete-proj-${suffix}`, task: `delete-task-${suffix}` };
		await with_test_db(async (db) => {
			await db.insert(user).values({ id: ids.user, name: "other", email: `${ids.user}@test.invalid` });
			await db.insert(project).values({ id: ids.project, owner_id: ids.user, project_id: ids.project, name: "other" });
			await db.insert(task).values({ id: ids.task, owner_id: ids.user, project_id: ids.project, title: "theirs" });
		});

		const response = await fetch(`${TEST_BASE_URL}/tasks/${ids.task}`, {
			method: "DELETE",
			headers: { Authorization: `Bearer ${t.client.getApiKey()}` },
		});

		expect(response.status).toBe(404);
		await with_test_db(async (db) => {
			const rows = await db.select().from(task).where(eq(task.id, ids.task));
			expect(rows.at(0)?.deleted).toBe(false);
			await db.delete(task).where(eq(task.id, ids.task));
			await db.delete(project).where(eq(project.id, ids.project));
			await db.delete(user).where(eq(user.id, ids.user));
		});
	});
});
