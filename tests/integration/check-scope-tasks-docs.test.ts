import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { z } from "zod";
import { ApiClient } from "@devpad/api";
import type { Project } from "@devpad/schema";
import type { SessionIntrospectionResult } from "@devpad/schema/contracts";
import { TestDataFactory } from "./factories";
import { getSharedApiClient, TEST_BASE_URL, TEST_USER_ID } from "./setup";
import { CleanupManager } from "../shared/cleanup-manager";
import { dev_session_introspector } from "../../packages/worker/src/lib/session-introspector.js";

/**
 * phase 3 (task 3.4b) — cross-project scope enforcement for the read-only
 * `check` principal (tasks + docs routes this task owns) and for
 * project-scoped API keys. The test environment's check allowlist is the
 * single project named "devpad" (see `check-principal.ts`'s
 * `DEV_TEST_PROJECTS`), so a second same-owner project stands in for the
 * non-allowlisted one.
 *
 * Statuses: the check principal gets a bare 404 on out-of-scope single
 * resources (no existence leak); scoped API keys keep the 403 their
 * original guards are pinned to (tests/integration/scoped-keys.test.ts).
 */

const BASE = "http://localhost:3001/api/v1";

const active_check_session = (sub: string, scope: readonly string[] = ["check:read"]): SessionIntrospectionResult => ({
	active: true,
	sub,
	scope: [...scope],
	package_ids: [],
	trust_policy_id: "trust_check_scope_test",
	expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
});

const with_session = (token: string): RequestInit => ({ headers: { Authorization: `Session ${token}` } });

const TOKEN = { check: "check-scope-tasks-docs-tok" };

const task_list_schema = z.array(z.object({ task: z.object({ project_id: z.string().nullable() }) }));
const doc_list_schema = z.array(z.object({ id: z.string() }));

describe("check principal + scoped keys — tasks/docs project scope (task 3.4b)", () => {
	const ctx: { client: ApiClient; cleanup: CleanupManager } = {
		client: null as unknown as ApiClient,
		cleanup: null as unknown as CleanupManager,
	};
	let devpad_project: Project;
	let other_project: Project;
	let devpad_task_id = "";
	let other_task_id = "";
	let devpad_doc_id = "";
	let other_doc_id = "";

	beforeAll(async () => {
		ctx.client = await getSharedApiClient();
		ctx.cleanup = new CleanupManager(ctx.client);

		// The allowlisted project is slug-pinned ("devpad"); another file in
		// this suite may have created it — reuse a leftover rather than
		// colliding on the unique slug.
		const existing = await ctx.client.projects.getByName("devpad");
		if (existing.ok) {
			devpad_project = existing.value;
		} else {
			const created = await ctx.client.projects.create(
				TestDataFactory.createRealisticProject(TEST_USER_ID, { project_id: "devpad", name: "devpad" }),
			);
			if (!created.ok) throw new Error(`seed allowlisted project failed: ${created.error.message}`);
			devpad_project = created.value;
		}
		ctx.cleanup.registerProject(devpad_project);

		const other = await ctx.client.projects.create(
			TestDataFactory.createRealisticProject(TEST_USER_ID, {
				project_id: "check-scope-other",
				name: "check-scope-other",
			}),
		);
		if (!other.ok) throw new Error(`seed other project failed: ${other.error.message}`);
		ctx.cleanup.registerProject(other);
		other_project = other.value;

		const create_task = async (project: Project, title: string) => {
			const created = await ctx.client.tasks.create({
				title,
				project_id: project.id,
				owner_id: TEST_USER_ID,
				progress: "UNSTARTED",
				priority: "MEDIUM",
			});
			if (!created.ok) throw new Error(`seed task failed: ${created.error.message}`);
			ctx.cleanup.registerTask(created.value);
			return created.value.task.id;
		};
		devpad_task_id = await create_task(devpad_project, "check-scope in-scope task");
		other_task_id = await create_task(other_project, "check-scope out-of-scope task");

		const push_doc = async (project: Project, title: string) => {
			const pushed = await ctx.client.docs.push({
				project_id: project.id,
				kind: "plan",
				title,
				html: `<p>${title}</p>`,
			});
			if (!pushed.ok) throw new Error(`seed doc failed: ${pushed.error.message}`);
			return pushed.value.id;
		};
		devpad_doc_id = await push_doc(devpad_project, "check-scope in-scope doc");
		other_doc_id = await push_doc(other_project, "check-scope out-of-scope doc");

		dev_session_introspector().register(TOKEN.check, active_check_session("check-ci"));
	});

	afterAll(async () => {
		await ctx.cleanup.cleanupAll();
	});

	test("check: allowlisted project reads 200, other-project single resources 404", async () => {
		const by_project = await fetch(`${BASE}/tasks?project=${devpad_project.id}`, with_session(TOKEN.check));
		expect(by_project.status).toBe(200);

		const single = await fetch(`${BASE}/tasks?id=${devpad_task_id}`, with_session(TOKEN.check));
		expect(single.status).toBe(200);

		const tree = await fetch(`${BASE}/tasks/${devpad_task_id}/tree`, with_session(TOKEN.check));
		expect(tree.status).toBe(200);

		const ancestors = await fetch(`${BASE}/tasks/${devpad_task_id}/ancestors`, with_session(TOKEN.check));
		expect(ancestors.status).toBe(200);

		const foreign_single = await fetch(`${BASE}/tasks?id=${other_task_id}`, with_session(TOKEN.check));
		expect(foreign_single.status).toBe(404);

		const foreign_tree = await fetch(`${BASE}/tasks/${other_task_id}/tree`, with_session(TOKEN.check));
		expect(foreign_tree.status).toBe(404);

		const foreign_ancestors = await fetch(`${BASE}/tasks/${other_task_id}/ancestors`, with_session(TOKEN.check));
		expect(foreign_ancestors.status).toBe(404);
	});

	test("check: task lists are filtered to the allowlisted project", async () => {
		const other = await fetch(`${BASE}/tasks?project=${other_project.id}`, with_session(TOKEN.check));
		expect(other.status).toBe(200);
		const other_body: unknown = await other.json();
		expect(task_list_schema.parse(other_body)).toEqual([]);

		const all = await fetch(`${BASE}/tasks`, with_session(TOKEN.check));
		expect(all.status).toBe(200);
		const all_body: unknown = await all.json();
		const tasks = task_list_schema.parse(all_body);
		expect(tasks.length).toBeGreaterThan(0);
		expect(tasks.every((t) => t.task.project_id === devpad_project.id)).toBe(true);
	});

	test("check: docs reads are scoped — other-project docs 404, lists filtered", async () => {
		const list = await fetch(`${BASE}/docs?project_id=${devpad_project.id}`, with_session(TOKEN.check));
		expect(list.status).toBe(200);
		const list_body: unknown = await list.json();
		const docs = doc_list_schema.parse(list_body);
		expect(docs.some((d) => d.id === devpad_doc_id)).toBe(true);

		const pull = await fetch(`${BASE}/docs/${devpad_doc_id}`, with_session(TOKEN.check));
		expect(pull.status).toBe(200);

		const foreign_list = await fetch(`${BASE}/docs?project_id=${other_project.id}`, with_session(TOKEN.check));
		expect(foreign_list.status).toBe(404);

		const foreign_pull = await fetch(`${BASE}/docs/${other_doc_id}`, with_session(TOKEN.check));
		expect(foreign_pull.status).toBe(404);

		const foreign_versions = await fetch(`${BASE}/docs/${other_doc_id}/versions`, with_session(TOKEN.check));
		expect(foreign_versions.status).toBe(404);

		const foreign_render = await fetch(`${BASE}/docs/${other_doc_id}/render`, with_session(TOKEN.check));
		expect(foreign_render.status).toBe(404);
	});

	test("scoped API key: same scope enforcement, legacy 403 on out-of-scope single resources", async () => {
		const key = await ctx.client.auth.keys.create({ scope: "devpad", project_id: devpad_project.id });
		if (!key.ok) throw new Error(`mint scoped key failed: ${key.error.message}`);
		const scoped = new ApiClient({ api_key: key.value.key.raw_key, base_url: TEST_BASE_URL });

		const in_scope = await scoped.tasks.find(devpad_task_id);
		expect(in_scope.ok).toBe(true);

		const out_of_scope = await scoped.tasks.find(other_task_id);
		expect(out_of_scope.ok).toBe(false);
		if (!out_of_scope.ok) expect(out_of_scope.error.status_code).toBe(403);

		const foreign_tree = await fetch(`${BASE}/tasks/${other_task_id}/tree`, {
			headers: { Authorization: `Bearer ${key.value.key.raw_key}` },
		});
		expect(foreign_tree.status).toBe(403);

		const foreign_list = await fetch(`${BASE}/tasks?project=${other_project.id}`, {
			headers: { Authorization: `Bearer ${key.value.key.raw_key}` },
		});
		expect(foreign_list.status).toBe(200);
		const foreign_body: unknown = await foreign_list.json();
		expect(task_list_schema.parse(foreign_body)).toEqual([]);

		const all = await fetch(`${BASE}/tasks`, { headers: { Authorization: `Bearer ${key.value.key.raw_key}` } });
		expect(all.status).toBe(200);
		const all_body: unknown = await all.json();
		const tasks = task_list_schema.parse(all_body);
		expect(tasks.every((t) => t.task.project_id === devpad_project.id)).toBe(true);

		const doc_in_scope = await scoped.docs.pull(devpad_doc_id);
		expect(doc_in_scope.ok).toBe(true);

		const foreign_doc_list = await fetch(`${BASE}/docs?project_id=${other_project.id}`, {
			headers: { Authorization: `Bearer ${key.value.key.raw_key}` },
		});
		expect(foreign_doc_list.status).toBe(403);

		const foreign_doc = await fetch(`${BASE}/docs/${other_doc_id}`, {
			headers: { Authorization: `Bearer ${key.value.key.raw_key}` },
		});
		expect(foreign_doc.status).toBe(403);

		const pending = await fetch(`${BASE}/reviews/pending`, {
			headers: { Authorization: `Bearer ${key.value.key.raw_key}` },
		});
		expect(pending.status).toBe(200);
	});
});
