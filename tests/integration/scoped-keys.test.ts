import { beforeAll, describe, expect, test } from "bun:test";
import { ApiClient } from "@devpad/api";
import type { Project } from "@devpad/schema";
import { setupIntegration } from "../shared/base-integration-test";
import { TestDataFactory } from "./factories";
import { TEST_BASE_URL, TEST_USER_ID } from "./setup";
import { mint_key_as_user } from "./user-keys";

const t = setupIntegration();

async function createScopedClient(project_id?: string): Promise<ApiClient> {
	const result = await t.client.auth.keys.create({ scope: "devpad", project_id });
	if (!result.ok) throw new Error(`Failed to mint API key: ${result.error.message}`);
	return new ApiClient({ api_key: result.value.key.raw_key, base_url: TEST_BASE_URL });
}

const bearer = (key: string): Record<string, string> => ({ Authorization: `Bearer ${key}` });

const post_json = (path: string, headers: Record<string, string>, body: unknown): Promise<Response> =>
	fetch(`${TEST_BASE_URL}${path}`, {
		method: "POST",
		headers: { "Content-Type": "application/json", ...headers },
		body: JSON.stringify(body),
	});

const key_count = async (): Promise<number> => {
	const listed = await t.client.auth.keys.list();
	if (!listed.ok) throw new Error(`Failed to list keys: ${listed.error.message}`);
	return listed.value.length;
};

const session_of = async (key: string): Promise<unknown> => {
	const response = await fetch(new URL("/api/auth/session", TEST_BASE_URL), { headers: bearer(key) });
	const body: unknown = await response.json();
	return body;
};

describe("API keys create only their own type", () => {
	test("narrow keys cannot create an all key, and no row is written", async () => {
		const narrow = await Promise.all((["blog", "media", "pulse", "devpad"] as const).map((s) => mint_key_as_user(s)));
		const before = await key_count();

		const responses = await Promise.all(narrow.map((key) => post_json("/keys", bearer(key), { scope: "all" })));

		expect(responses.map((response) => response.status)).toEqual([403, 403, 403, 403]);
		expect(await key_count()).toBe(before);
	});

	test("a blog key sending no scope is refused", async () => {
		const blog = await mint_key_as_user("blog");
		const before = await key_count();

		expect((await post_json("/keys", bearer(blog), {})).status).toBe(403);
		expect(await key_count()).toBe(before);
	});

	test("an all key and a devpad key can still create what they are allowed", async () => {
		const all = await mint_key_as_user("all");
		const devpad = await mint_key_as_user("devpad");

		expect((await post_json("/keys", bearer(all), { scope: "pulse" })).status).toBe(200);
		expect((await post_json("/keys", bearer(all), { scope: "all" })).status).toBe(200);
		expect((await post_json("/keys", bearer(devpad), { scope: "devpad" })).status).toBe(200);
	});

	test("listing and revoking keys takes a devpad or all key", async () => {
		const pulse = await mint_key_as_user("pulse");

		const listed = await fetch(`${TEST_BASE_URL}/keys`, { headers: bearer(pulse) });
		const revoked = await fetch(`${TEST_BASE_URL}/keys/some-id`, { method: "DELETE", headers: bearer(pulse) });

		expect([listed.status, revoked.status]).toEqual([403, 403]);
	});

	test("blog tokens follow the same rule", async () => {
		const devpad = await mint_key_as_user("devpad");
		const blog = await mint_key_as_user("blog");
		const body = { name: "rule-check" };

		expect((await post_json("/blog/tokens", bearer(devpad), body)).status).toBe(403);
		expect((await post_json("/blog/tokens", bearer(blog), body)).status).toBe(201);
	});

	test("a project-scoped key cannot create an all-projects blog token", async () => {
		const created = await t.client.projects.create(TestDataFactory.createRealisticProject());
		if (!created.ok) throw new Error(`Failed to create project: ${created.error.message}`);
		t.cleanup.registerProject(created.value);
		const scoped = await mint_key_as_user("all", created.value.id);

		expect((await post_json("/blog/tokens", bearer(scoped), { name: "rule-check" })).status).toBe(403);
	});

	test("the session response names the project of a project-scoped key only", async () => {
		const created = await t.client.projects.create(TestDataFactory.createRealisticProject());
		if (!created.ok) throw new Error(`Failed to create project: ${created.error.message}`);
		t.cleanup.registerProject(created.value);

		const scoped = await session_of(await mint_key_as_user("pulse", created.value.id));
		const unscoped = await session_of(await mint_key_as_user("pulse"));

		expect(scoped).toMatchObject({ scope: "pulse", project_id: created.value.id });
		expect(unscoped).toMatchObject({ scope: "pulse" });
		expect(unscoped).not.toHaveProperty("project_id");
	});
});

describe("Per-project scoped API keys (task A3.1)", () => {
	let project_a: Project;
	let project_b: Project;

	beforeAll(async () => {
		const a = await t.client.projects.create(TestDataFactory.createRealisticProject());
		if (!a.ok) throw new Error(`Failed to create project A: ${a.error.message}`);
		t.cleanup.registerProject(a.value);
		project_a = a.value;

		const b = await t.client.projects.create(TestDataFactory.createRealisticProject());
		if (!b.ok) throw new Error(`Failed to create project B: ${b.error.message}`);
		t.cleanup.registerProject(b.value);
		project_b = b.value;
	});

	test("a key scoped to project A can create and read a task in project A", async () => {
		const scoped = await createScopedClient(project_a.id);

		const created = await scoped.tasks.create({
			title: "in-scope task",
			project_id: project_a.id,
			owner_id: TEST_USER_ID,
			progress: "UNSTARTED",
			priority: "MEDIUM",
		});
		expect(created.ok).toBe(true);
		if (!created.ok) return;
		t.cleanup.registerTask(created.value);

		const fetched = await scoped.tasks.find(created.value.task.id);
		expect(fetched.ok).toBe(true);
	});

	test("a key scoped to project A gets 403 reading a task in project B", async () => {
		const scoped = await createScopedClient(project_a.id);

		const task_b = await t.client.tasks.create({
			title: "out-of-scope task",
			project_id: project_b.id,
			owner_id: TEST_USER_ID,
			progress: "UNSTARTED",
			priority: "MEDIUM",
		});
		expect(task_b.ok).toBe(true);
		if (!task_b.ok) return;
		t.cleanup.registerTask(task_b.value);

		const fetched = await scoped.tasks.find(task_b.value.task.id);
		expect(fetched.ok).toBe(false);
		if (fetched.ok) return;
		expect(fetched.error.status_code).toBe(403);
	});

	test("a key scoped to project A gets 403 creating a task in project B", async () => {
		const scoped = await createScopedClient(project_a.id);

		const created = await scoped.tasks.create({
			title: "cross-project create attempt",
			project_id: project_b.id,
			owner_id: TEST_USER_ID,
			progress: "UNSTARTED",
			priority: "MEDIUM",
		});
		expect(created.ok).toBe(false);
		if (created.ok) return;
		expect(created.error.status_code).toBe(403);
	});

	test("a legacy null-scope key reads/writes any of the user's projects unaffected", async () => {
		const legacy = await createScopedClient(undefined);

		const task_a = await legacy.tasks.create({
			title: "legacy key task in A",
			project_id: project_a.id,
			owner_id: TEST_USER_ID,
			progress: "UNSTARTED",
			priority: "MEDIUM",
		});
		expect(task_a.ok).toBe(true);
		if (task_a.ok) t.cleanup.registerTask(task_a.value);

		const task_b = await legacy.tasks.create({
			title: "legacy key task in B",
			project_id: project_b.id,
			owner_id: TEST_USER_ID,
			progress: "UNSTARTED",
			priority: "MEDIUM",
		});
		expect(task_b.ok).toBe(true);
		if (task_b.ok) t.cleanup.registerTask(task_b.value);
	});
});
