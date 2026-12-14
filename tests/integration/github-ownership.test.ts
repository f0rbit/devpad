import { beforeAll, describe, expect, test } from "bun:test";
import type { Project, TaskWithDetails } from "@devpad/schema";
import { api_keys, github_installation, task, task_issue } from "@devpad/schema/database/schema";
import { SqlCompletionEngine } from "../../packages/core/src/services/graph/completion.js";
import { eq } from "drizzle-orm";
import { setupIntegration } from "../shared/base-integration-test";
import { with_test_db } from "../shared/test-db";
import { createUserSessionCookie } from "../shared/test-utils";
import { TestDataFactory } from "./factories";
import { TEST_BASE_URL, TEST_USER_ID } from "./setup";

const t = setupIntegration();

let project: Project;

/**
 * devpad-inbox task 1.4 (AD-6) — an ACTIVE GitHub issue mirror
 * (`task_issue.detached_at IS NULL`) owns the task's title/description and
 * its COMPLETED transition; `force` never overrides. Mirrors are seeded
 * directly through `with_test_db` (real `github_installation` + `task_issue`
 * rows — FKs are ON, so referenced rows must exist), since only the mirror
 * writer (not yet wired from HTTP) creates those bindings.
 */

let next_installation_id = 91_000;
let next_issue_number = 101;

type MirrorSeed = { url: string; number: number };

async function seed_mirror(task_id: string, detached = false): Promise<MirrorSeed> {
	const installation_id = next_installation_id++;
	const number = next_issue_number++;
	const url = `https://github.com/acme/widgets/issues/${String(number)}`;
	await with_test_db(async (db) => {
		await db.insert(github_installation).values({
			installation_id,
			user_id: TEST_USER_ID,
			account_id: 501,
			account_login: "acme",
			account_type: "User",
			repository_selection: "all",
			permissions: { issues: "write" },
		});
		await db.insert(task_issue).values({
			task_id,
			installation_id,
			repo_id: 800_000 + number,
			repo: "acme/widgets",
			number,
			url,
			node_id: `I_${String(installation_id)}`,
			state: "open",
			labels: [],
			comments: 0,
			detached_at: detached ? new Date().toISOString() : null,
			complete_on: "closed",
			synced_at: new Date().toISOString(),
		});
	});
	return { url, number };
}

async function create_task(title: string): Promise<TaskWithDetails> {
	const created = await t.client.tasks.create({
		title,
		project_id: project.id,
		owner_id: TEST_USER_ID,
		progress: "UNSTARTED",
		priority: "MEDIUM",
	});
	if (!created.ok) throw new Error(`Failed to create task: ${created.error.message}`);
	t.cleanup.registerTask(created.value);
	return created.value;
}

async function mirrored_task(
	title: string,
	detached = false,
): Promise<{ id: string; rev: number; mirror: MirrorSeed }> {
	const created = await create_task(title);
	const mirror = await seed_mirror(created.task.id, detached);
	return { id: created.task.id, rev: created.task.rev, mirror };
}

async function mint_api_key(): Promise<string> {
	const value = `devpad_${crypto.randomUUID()}`;
	await with_test_db(async (db) => {
		const hash_buffer = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
		const key_hash = Array.from(new Uint8Array(hash_buffer))
			.map((b) => b.toString(16).padStart(2, "0"))
			.join("");
		await db.insert(api_keys).values({ user_id: TEST_USER_ID, key_hash, scope: "devpad" });
	});
	return value;
}

type Auth = Record<string, string>;

const bearer_auth = (token: string): Auth => ({ authorization: `Bearer ${token}` });

const is_record = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const json_of = async (res: Response): Promise<Record<string, unknown>> => {
	const raw: unknown = await res.json();
	return is_record(raw) ? raw : {};
};

async function patch_task(
	auth: Auth,
	body: Record<string, unknown>,
): Promise<{ status: number; json: Record<string, unknown> }> {
	const res = await fetch(`${TEST_BASE_URL}/tasks`, {
		method: "PATCH",
		headers: { "content-type": "application/json", ...auth },
		body: JSON.stringify(body),
	});
	return { status: res.status, json: await json_of(res) };
}

async function done_task(
	auth: Auth,
	task_id: string,
	base_rev: number,
): Promise<{ status: number; json: Record<string, unknown> }> {
	const res = await fetch(`${TEST_BASE_URL}/tasks/${task_id}/done`, {
		method: "POST",
		headers: { "content-type": "application/json", ...auth },
		body: JSON.stringify({ base_rev }),
	});
	return { status: res.status, json: await json_of(res) };
}

async function apply_update(
	auth: Auth,
	task_id: string,
	base_rev: number,
	data: Record<string, unknown>,
): Promise<{ status: number; json: Record<string, unknown> }> {
	const res = await fetch(`${TEST_BASE_URL}/tasks/apply`, {
		method: "POST",
		headers: { "content-type": "application/json", ...auth },
		body: JSON.stringify({
			idempotency_key: `own_${crypto.randomUUID()}`,
			ops: [{ op: "update", id: task_id, base_rev, data }],
		}),
	});
	return { status: res.status, json: await json_of(res) };
}

const expect_github_owned = (
	json: Record<string, unknown>,
	url: string,
	fields: string[],
	extra: Record<string, unknown> = {},
): void => {
	expect(json.error).toBe("github_owned");
	expect(json.fields).toEqual(fields);
	expect(json.url).toBe(url);
	expect(String(json.message)).toContain("close acme/widgets#");
	expect(String(json.message)).toContain("Fixes #");
	for (const [key, value] of Object.entries(extra)) expect(json[key]).toEqual(value);
};

describe("GitHub-owned mirrored tasks (devpad-inbox task 1.4, AD-6)", () => {
	let api_key: string;
	let user_cookie: string;

	beforeAll(async () => {
		const created = await t.client.projects.create(TestDataFactory.createRealisticProject());
		if (!created.ok) throw new Error(`Failed to create project: ${created.error.message}`);
		t.cleanup.registerProject(created.value);
		project = created.value;
		api_key = await mint_api_key();
		user_cookie = await createUserSessionCookie();
	});

	test("api channel: PATCH title and description are 409 github_owned, force included", async () => {
		const { id, mirror } = await mirrored_task("mirrored: patch fields");

		const titled = await patch_task(bearer_auth(api_key), { id, title: "client rename", owner_id: TEST_USER_ID });
		expect(titled.status).toBe(409);
		expect_github_owned(titled.json, mirror.url, ["title"]);

		const described = await patch_task(bearer_auth(api_key), {
			id,
			description: "client text",
			owner_id: TEST_USER_ID,
		});
		expect(described.status).toBe(409);
		expect_github_owned(described.json, mirror.url, ["description"]);

		const forced = await patch_task(bearer_auth(api_key), {
			id,
			title: "client rename",
			owner_id: TEST_USER_ID,
			force: true,
		});
		expect(forced.status).toBe(409);
		expect_github_owned(forced.json, mirror.url, ["title"]);
	});

	test("user channel: PATCH title is 409 github_owned, force included", async () => {
		const { id, mirror } = await mirrored_task("mirrored: user patch");

		const plain = await patch_task({ cookie: user_cookie }, { id, title: "human rename", owner_id: TEST_USER_ID });
		expect(plain.status).toBe(409);
		expect_github_owned(plain.json, mirror.url, ["title"]);

		const forced = await patch_task(
			{ cookie: user_cookie },
			{ id, title: "human rename", owner_id: TEST_USER_ID, force: true },
		);
		expect(forced.status).toBe(409);
		expect_github_owned(forced.json, mirror.url, ["title"]);
	});

	test("apply update op: title is 409 github_owned with op_index", async () => {
		const { id, rev, mirror } = await mirrored_task("mirrored: apply update");

		const applied = await apply_update(bearer_auth(api_key), id, rev, { title: "apply rename" });
		expect(applied.status).toBe(409);
		expect_github_owned(applied.json, mirror.url, ["title"], { op_index: 0 });
	});

	test("done is 409 github_owned on both channels, and the upsert fresh-complete path too", async () => {
		const { id, rev, mirror } = await mirrored_task("mirrored: completion");

		const api_done = await done_task(bearer_auth(api_key), id, rev);
		expect(api_done.status).toBe(409);
		expect_github_owned(api_done.json, mirror.url, ["completed"]);

		const user_done = await done_task({ cookie: user_cookie }, id, rev);
		expect(user_done.status).toBe(409);
		expect_github_owned(user_done.json, mirror.url, ["completed"]);

		const fresh_complete = await patch_task(bearer_auth(api_key), {
			id,
			progress: "COMPLETED",
			owner_id: TEST_USER_ID,
		});
		expect(fresh_complete.status).toBe(409);
		expect_github_owned(fresh_complete.json, mirror.url, ["completed"]);
	});

	test("local fields stay writable on an active mirror", async () => {
		const { id } = await mirrored_task("mirrored: local fields");

		const local = await t.client.tasks.upsert({
			id,
			priority: "HIGH",
			progress: "IN_PROGRESS",
			summary: "local-only edit",
			owner_id: TEST_USER_ID,
		});
		expect(local.ok).toBe(true);
		if (local.ok) {
			expect(local.value.task.priority).toBe("HIGH");
			expect(local.value.task.progress).toBe("IN_PROGRESS");
		}

		const other = await create_task("mirror: link target");
		const link = await t.client.tasks.link({
			src_id: id,
			dst_id: other.task.id,
			kind: "relates_to",
		});
		expect(link.ok).toBe(true);

		const claim = await t.client.tasks.claim(id, { actor: "user:tester", base_rev: 0 });
		expect(claim.ok).toBe(true);
	});

	test("a detached mirror is fully writable and completable", async () => {
		const { id, rev } = await mirrored_task("mirrored: detached", true);

		const renamed = await t.client.tasks.upsert({ id, title: "detached rename", owner_id: TEST_USER_ID });
		expect(renamed.ok).toBe(true);
		if (renamed.ok) expect(renamed.value.task.title).toBe("detached rename");

		const done = await t.client.tasks.done(id, { base_rev: rev });
		expect(done.ok).toBe(true);
		if (done.ok) {
			expect(done.value.completed.progress).toBe("COMPLETED");
			// Bearer-key auth is the api channel — the via stamp follows the writer.
			expect(done.value.completed.completed_via).toBe("api");
		}
	});

	test("a non-mirrored task is unaffected", async () => {
		const created = await create_task("plain task");
		const id = created.task.id;

		const renamed = await t.client.tasks.upsert({ id, title: "plain rename", owner_id: TEST_USER_ID });
		expect(renamed.ok).toBe(true);

		const done = await t.client.tasks.done(id, { base_rev: renamed.ok ? renamed.value.task.rev : created.task.rev });
		expect(done.ok).toBe(true);
	});

	test("a github-completed row reopens only through the github actor", async () => {
		const { id } = await mirrored_task("mirrored: github reopen", true);
		const done = await t.client.tasks.done(id, { base_rev: 0 });
		expect(done.ok).toBe(true);
		await with_test_db(async (db) => {
			await db.update(task).set({ completed_via: "github" }).where(eq(task.id, id));
		});

		const user_reopen = await fetch(`${TEST_BASE_URL}/tasks/${id}/reopen`, {
			method: "POST",
			headers: { "content-type": "application/json", cookie: user_cookie },
		});
		expect(user_reopen.status).toBe(409);
		const body = await json_of(user_reopen);
		expect(String(body.error)).toContain("mirror");

		const github_reopen = await with_test_db(async (db) => {
			const engine = new SqlCompletionEngine(db);
			return engine.reopen(id, "github");
		});
		expect(github_reopen.ok).toBe(true);
		if (github_reopen.ok) {
			expect(github_reopen.value.reopened.progress).toBe("IN_PROGRESS");
			expect(github_reopen.value.reopened.completed_via).toBeNull();
		}
	});
});
