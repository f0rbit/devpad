import { beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { Project } from "@devpad/schema";
import { api_keys, task } from "@devpad/schema/database/schema";
import { edge_summary_for } from "../../packages/core/src/services/graph/edge-summary.js";
import { setupIntegration } from "../shared/base-integration-test";
import { with_test_db } from "../shared/test-db";
import { createUserSessionCookie } from "../shared/test-utils";
import { TestDataFactory } from "./factories";
import { TEST_BASE_URL, TEST_USER_ID } from "./setup";

const t = setupIntegration();

let project: Project;

/**
 * devpad-inbox task 2.3 (AD-12) — `kind:"human"` shares the approval-kind
 * guard: completion is user-channel-only (`HUMAN_ONLY_KINDS`), and every
 * open human task is a `human_task` item in `/reviews/pending` (instructions
 * = task description, `blocks` = the open consumer titles it blocks).
 */

let next_key = 0;

async function mint_api_key(): Promise<string> {
	next_key++;
	const value = `devpad_human_${String(next_key)}_${crypto.randomUUID()}`;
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
const cookie_auth = (cookie: string): Auth => ({ cookie });

const is_record = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const json_of = async (res: Response): Promise<Record<string, unknown>> => {
	const raw: unknown = await res.json();
	return is_record(raw) ? raw : {};
};

type DoneResponse = { status: number; json: Record<string, unknown> };

async function done_task(auth: Auth, task_id: string, base_rev: number): Promise<DoneResponse> {
	const res = await fetch(`${TEST_BASE_URL}/tasks/${task_id}/done`, {
		method: "POST",
		headers: { "content-type": "application/json", ...auth },
		body: JSON.stringify({ base_rev }),
	});
	return { status: res.status, json: await json_of(res) };
}

type TaskRef = { id: string; rev: number };

async function create_task(body: Record<string, unknown>): Promise<TaskRef> {
	const created = await t.client.tasks.create({
		owner_id: TEST_USER_ID,
		project_id: project.id,
		progress: "UNSTARTED",
		priority: "MEDIUM",
		...body,
	});
	if (!created.ok) throw new Error(`Failed to create task: ${created.error.message}`);
	t.cleanup.registerTask(created.value);
	return { id: created.value.task.id, rev: created.value.task.rev };
}

describe("human-only completion + human_task review items (devpad-inbox task 2.3, AD-12)", () => {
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

	test("api-channel done on a human task is 403 approval_channel; user-channel done succeeds", async () => {
		const { id, rev } = await create_task({ title: "human: confirm rollout", kind: "human" });

		const api_done = await done_task(bearer_auth(api_key), id, rev);
		expect(api_done.status).toBe(403);
		expect(String(api_done.json.error)).toContain("is a human task");
		expect(api_done.json.task_id).toBe(id);

		const user_done = await done_task(cookie_auth(user_cookie), id, rev);
		expect(user_done.status).toBe(200);
		expect(user_done.json.completed).toBeTruthy();
		const completed = user_done.json.completed as Record<string, unknown>;
		expect(completed.progress).toBe("COMPLETED");
		expect(completed.completed_via).toBe("user");
	});

	test("apply create op cannot insert a pre-COMPLETED human task (same guard as approval)", async () => {
		const res = await fetch(`${TEST_BASE_URL}/tasks/apply`, {
			method: "POST",
			headers: { "content-type": "application/json", ...bearer_auth(api_key) },
			body: JSON.stringify({
				idempotency_key: `human_bypass_${crypto.randomUUID()}`,
				ops: [
					{
						op: "create",
						data: { owner_id: TEST_USER_ID, title: "Sneaky human", kind: "human", progress: "COMPLETED" },
					},
				],
			}),
		});
		expect(res.status).toBe(403);
		const body = await json_of(res);
		expect(String(body.error)).toContain("is a human task");
	});

	test("open human tasks appear in /reviews/pending as human_task and disappear once completed", async () => {
		const { id } = await create_task({
			title: "human: sign the release",
			kind: "human",
			description: "check the changelog and sign off",
		});
		const consumer = await create_task({ title: "consumer: ship it" });
		const linked = await t.client.tasks.link({ src_id: id, dst_id: consumer.id, kind: "blocks" });
		expect(linked.ok).toBe(true);

		const pending_res = await fetch(`${TEST_BASE_URL}/reviews/pending`, { headers: bearer_auth(api_key) });
		expect(pending_res.status).toBe(200);
		const pending = await json_of(pending_res);
		const items = Array.isArray(pending.items) ? (pending.items as unknown[]) : [];
		const human_items = items.filter((i): i is Record<string, unknown> => is_record(i) && i.kind === "human_task");
		const mine = human_items.find((i) => i.subject_id === id);
		expect(mine).toBeTruthy();
		if (!mine) return;
		expect(mine.title).toBe("human: sign the release");
		expect(mine.instructions).toBe("check the changelog and sign off");
		expect(mine.project_id).toBe(project.id);
		expect(mine.blocks).toEqual(["consumer: ship it"]);

		// User-channel completion removes it (and only it) from the queue.
		const user_done = await done_task(cookie_auth(user_cookie), id, 0);
		expect(user_done.status).toBe(200);

		const after_res = await fetch(`${TEST_BASE_URL}/reviews/pending`, { headers: bearer_auth(api_key) });
		const after = await json_of(after_res);
		const after_items = Array.isArray(after.items) ? (after.items as unknown[]) : [];
		expect(after_items.some((i) => is_record(i) && i.subject_id === id)).toBe(false);
	});

	test("a consumer blocked by the human task becomes ready after completion", async () => {
		const human = await create_task({ title: "human: gate", kind: "human" });
		const consumer = await create_task({ title: "consumer: after gate" });
		const linked = await t.client.tasks.link({ src_id: human.id, dst_id: consumer.id, kind: "blocks" });
		expect(linked.ok).toBe(true);

		const before = await with_test_db((db) => edge_summary_for(db, [consumer.id]));
		expect(before.ok).toBe(true);
		if (before.ok) {
			const summary = before.value[consumer.id];
			expect(summary?.blocked_count).toBe(1);
			expect(summary?.ready).toBe(false);
		}

		const user_done = await done_task(cookie_auth(user_cookie), human.id, human.rev);
		expect(user_done.status).toBe(200);

		const after = await with_test_db((db) => edge_summary_for(db, [consumer.id]));
		expect(after.ok).toBe(true);
		if (after.ok) {
			const summary = after.value[consumer.id];
			expect(summary?.blocked_count).toBe(0);
			expect(summary?.ready).toBe(true);
		}
	});

	test("an ordinary task is still completable on the api channel", async () => {
		const { id, rev } = await create_task({ title: "plain: unaffected" });
		const api_done = await done_task(bearer_auth(api_key), id, rev);
		expect(api_done.status).toBe(200);
	});
});

/**
 * H1 hotfix — an api-channel request could rewrite `kind` (client-settable
 * on upsert_todo) and complete in ONE call: upsertTask wrote the new kind
 * before delegating the fresh-complete to SqlCompletionEngine, whose
 * human-only guard reads the row's post-write kind. The pre-write guards in
 * upsertTask/apply update close that; these tests pin every listed path.
 */
const row_of = async (task_id: string) =>
	with_test_db(async (db) => {
		const rows = await db.select().from(task).where(eq(task.id, task_id));
		expect(rows.length).toBe(1);
		return rows[0];
	});

describe("H1 hotfix — kind changes crossing a human-only kind are user-channel-only", () => {
	let api_key: string;
	let user_cookie: string;

	beforeAll(async () => {
		api_key = await mint_api_key();
		user_cookie = await createUserSessionCookie();
	});

	const patch_task = async (auth: Auth, body: Record<string, unknown>): Promise<DoneResponse> => {
		const res = await fetch(`${TEST_BASE_URL}/tasks`, {
			method: "PATCH",
			headers: { "content-type": "application/json", ...auth },
			body: JSON.stringify({ owner_id: TEST_USER_ID, ...body }),
		});
		return { status: res.status, json: await json_of(res) };
	};

	const apply_ops = async (auth: Auth, ops: unknown[]): Promise<DoneResponse> => {
		const res = await fetch(`${TEST_BASE_URL}/tasks/apply`, {
			method: "POST",
			headers: { "content-type": "application/json", ...auth },
			body: JSON.stringify({ idempotency_key: `h1_${crypto.randomUUID()}`, ops }),
		});
		return { status: res.status, json: await json_of(res) };
	};

	const unchanged = async (task_id: string, kind: string) => {
		const row = await row_of(task_id);
		expect(row.kind).toBe(kind);
		expect(row.progress).toBe("UNSTARTED");
	};

	test("api PATCH kind:task + COMPLETED on an approval task is 403 and changes nothing", async () => {
		const { id } = await create_task({ title: "approval: ship", kind: "approval" });
		const res = await patch_task(bearer_auth(api_key), { id, kind: "task", progress: "COMPLETED" });
		expect(res.status).toBe(403);
		expect(res.json.task_id).toBe(id);
		expect(String(res.json.error)).toContain("human-only kind");
		await unchanged(id, "approval");
	});

	test("api PATCH kind:task + COMPLETED on a human task is 403 and changes nothing", async () => {
		const { id } = await create_task({ title: "human: ship", kind: "human" });
		const res = await patch_task(bearer_auth(api_key), { id, kind: "task", progress: "COMPLETED" });
		expect(res.status).toBe(403);
		expect(res.json.task_id).toBe(id);
		await unchanged(id, "human");
	});

	test("apply update-kind then complete in one batch is rejected and rolls the whole batch back", async () => {
		const { id, rev } = await create_task({ title: "human: apply bypass", kind: "human" });
		const res = await apply_ops(bearer_auth(api_key), [
			{ op: "update", id, base_rev: rev, data: { kind: "task" } },
			{ op: "complete", id, base_rev: rev },
		]);
		expect(res.status).toBe(403);
		expect(String(res.json.error)).toContain("human-only kind");
		await unchanged(id, "human");
	});

	test("apply update-kind alone is rejected loudly (not silently ignored)", async () => {
		const { id, rev } = await create_task({ title: "human: apply kind", kind: "human" });
		const res = await apply_ops(bearer_auth(api_key), [{ op: "update", id, base_rev: rev, data: { kind: "task" } }]);
		expect(res.status).toBe(403);
		await unchanged(id, "human");
	});

	test("api PATCH kind:task alone (no completion) is 403, and a follow-up api /done stays 403", async () => {
		const { id, rev } = await create_task({ title: "human: two-step", kind: "human" });
		const patch = await patch_task(bearer_auth(api_key), { id, kind: "task" });
		expect(patch.status).toBe(403);
		await unchanged(id, "human");

		const done = await done_task(bearer_auth(api_key), id, rev);
		expect(done.status).toBe(403);
		expect(done.json.task_id).toBe(id);
		await unchanged(id, "human");
	});

	test("the same kind change succeeds on the user channel", async () => {
		const { id } = await create_task({ title: "human: user rewrites", kind: "human" });
		const patch = await patch_task(cookie_auth(user_cookie), { id, kind: "task" });
		expect(patch.status).toBe(200);
		const row = await row_of(id);
		expect(row.kind).toBe("task");
	});

	test("an api-channel update that does not touch kind is unaffected", async () => {
		const { id } = await create_task({ title: "plain: retitled" });
		const patch = await patch_task(bearer_auth(api_key), { id, title: "plain: retitled again" });
		expect(patch.status).toBe(200);
		const row = await row_of(id);
		expect(row.kind).toBe("task");
		expect(row.title).toBe("plain: retitled again");
	});
});
