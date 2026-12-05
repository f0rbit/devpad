import { beforeAll, describe, expect, test } from "bun:test";
import { ApiClient } from "@devpad/api";
import type { Project } from "@devpad/schema";
import { setupIntegration } from "../shared/base-integration-test";
import { TestDataFactory } from "./factories";
import { TEST_BASE_URL } from "./setup";

/**
 * phase 3 — scope enforcement on the WRITES the read-only pass
 * (check-scope-projects.test.ts / scoped-keys.test.ts) could not cover:
 * milestone / goal / project mutations, and the remaining project-keyed
 * reads (history, /milestones, /lens).
 *
 * Statuses follow the established split: writes outside a project-scoped
 * API key's scope are 403 (pinned by scoped-keys.test.ts for tasks); reads
 * outside scope are 404 (existence isn't leaked). Legacy unscoped keys and
 * cookie sessions are unrestricted throughout.
 */

const BASE = TEST_BASE_URL;

const t = setupIntegration();

type ScopedKey = {
	client: ApiClient;
	header: string;
};

async function createScopedKey(project_id?: string): Promise<ScopedKey> {
	const result = await t.client.auth.keys.create({ scope: "devpad", project_id });
	if (!result.ok) throw new Error(`Failed to mint API key: ${result.error.message}`);
	return {
		client: new ApiClient({ api_key: result.value.key.raw_key, base_url: TEST_BASE_URL }),
		header: `Bearer ${result.value.key.raw_key}`,
	};
}

const fetch_json = async (path: string, header: string, method: string, body?: unknown): Promise<Response> =>
	fetch(`${BASE}${path}`, {
		method,
		headers: { Authorization: header, "Content-Type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});

describe("scoped API key write enforcement (phase 3)", () => {
	let project_a: Project;
	let project_b: Project;
	let milestone_a = "";
	let milestone_b = "";
	let goal_a = "";
	let goal_b = "";
	let scoped: ScopedKey;
	let legacy: ScopedKey;

	beforeAll(async () => {
		const a = await t.client.projects.create(TestDataFactory.createRealisticProject());
		if (!a.ok) throw new Error(`Failed to create project A: ${a.error.message}`);
		t.cleanup.registerProject(a.value);
		project_a = a.value;

		const b = await t.client.projects.create(TestDataFactory.createRealisticProject());
		if (!b.ok) throw new Error(`Failed to create project B: ${b.error.message}`);
		t.cleanup.registerProject(b.value);
		project_b = b.value;

		const ms_a = await t.client.milestones.create({ project_id: project_a.id, name: "writes-ms-a" });
		if (!ms_a.ok) throw new Error(`Failed to seed milestone A: ${ms_a.error.message}`);
		milestone_a = ms_a.value.id;

		const ms_b = await t.client.milestones.create({ project_id: project_b.id, name: "writes-ms-b" });
		if (!ms_b.ok) throw new Error(`Failed to seed milestone B: ${ms_b.error.message}`);
		milestone_b = ms_b.value.id;

		const g_a = await t.client.goals.create({ milestone_id: milestone_a, name: "writes-goal-a" });
		if (!g_a.ok) throw new Error(`Failed to seed goal A: ${g_a.error.message}`);
		goal_a = g_a.value.id;

		const g_b = await t.client.goals.create({ milestone_id: milestone_b, name: "writes-goal-b" });
		if (!g_b.ok) throw new Error(`Failed to seed goal B: ${g_b.error.message}`);
		goal_b = g_b.value.id;

		scoped = await createScopedKey(project_a.id);
		legacy = await createScopedKey(undefined);
	});

	test("milestone create: in-scope project A succeeds, project B is 403", async () => {
		const in_scope = await scoped.client.milestones.create({ project_id: project_a.id, name: "scoped-ms-create" });
		expect(in_scope.ok).toBe(true);

		const out_of_scope = await scoped.client.milestones.create({ project_id: project_b.id, name: "cross-ms-create" });
		expect(out_of_scope.ok).toBe(false);
		if (out_of_scope.ok) return;
		expect(out_of_scope.error.status_code).toBe(403);
	});

	test("milestone update: renaming in A succeeds; targeting B is 403; moving A→B is 403", async () => {
		const rename_in_scope = await fetch_json(`/milestones/${milestone_a}`, scoped.header, "PATCH", {
			project_id: project_a.id,
			name: "renamed-in-scope",
		});
		expect(rename_in_scope.status).toBe(200);

		const patch_other = await fetch_json(`/milestones/${milestone_b}`, scoped.header, "PATCH", {
			project_id: project_b.id,
			name: "renamed-out-of-scope",
		});
		expect(patch_other.status).toBe(403);

		const move = await fetch_json(`/milestones/${milestone_a}`, scoped.header, "PATCH", {
			project_id: project_b.id,
			name: "moved-to-b",
		});
		expect(move.status).toBe(403);
	});

	test("milestone delete: project B is 403, project A succeeds", async () => {
		const created = await t.client.milestones.create({ project_id: project_a.id, name: "deletable-ms" });
		expect(created.ok).toBe(true);
		if (!created.ok) return;

		const delete_out_of_scope = await fetch_json(`/milestones/${milestone_b}`, scoped.header, "DELETE");
		expect(delete_out_of_scope.status).toBe(403);

		const delete_in_scope = await fetch_json(`/milestones/${created.value.id}`, scoped.header, "DELETE");
		expect(delete_in_scope.status).toBe(200);
	});

	test("milestone reads outside scope are 404 (milestones, lens, history)", async () => {
		const milestones_other = await fetch_json(`/projects/${project_b.id}/milestones`, scoped.header, "GET");
		expect(milestones_other.status).toBe(404);

		const lens_other = await fetch_json(`/projects/${project_b.id}/milestones/lens`, scoped.header, "GET");
		expect(lens_other.status).toBe(404);

		const history_other = await fetch_json(`/projects/${project_b.id}/history`, scoped.header, "GET");
		expect(history_other.status).toBe(404);

		const milestones_allow = await fetch_json(`/projects/${project_a.id}/milestones`, scoped.header, "GET");
		expect(milestones_allow.status).toBe(200);

		const lens_allow = await fetch_json(`/projects/${project_a.id}/milestones/lens`, scoped.header, "GET");
		expect(lens_allow.status).toBe(200);
	});

	test("goal create: in-scope milestone succeeds, project B's milestone is 403", async () => {
		const in_scope = await scoped.client.goals.create({ milestone_id: milestone_a, name: "scoped-goal-create" });
		expect(in_scope.ok).toBe(true);
		if (!in_scope.ok) return;

		const out_of_scope = await scoped.client.goals.create({ milestone_id: milestone_b, name: "cross-goal-create" });
		expect(out_of_scope.ok).toBe(false);
		if (out_of_scope.ok) return;
		expect(out_of_scope.error.status_code).toBe(403);
	});

	test("goal update/delete: resolving through the milestone — B is 403, moving A→B is 403", async () => {
		const rename_in_scope = await fetch_json(`/goals/${goal_a}`, scoped.header, "PATCH", {
			milestone_id: milestone_a,
			name: "goal-renamed-in-scope",
		});
		expect(rename_in_scope.status).toBe(200);

		const patch_other = await fetch_json(`/goals/${goal_b}`, scoped.header, "PATCH", {
			milestone_id: milestone_b,
			name: "goal-renamed-out-of-scope",
		});
		expect(patch_other.status).toBe(403);

		const move = await fetch_json(`/goals/${goal_a}`, scoped.header, "PATCH", {
			milestone_id: milestone_b,
			name: "goal-moved-to-b",
		});
		expect(move.status).toBe(403);

		const delete_out_of_scope = await fetch_json(`/goals/${goal_b}`, scoped.header, "DELETE");
		expect(delete_out_of_scope.status).toBe(403);
	});

	test("project mutations: scoped key cannot create a project or update B; update of A succeeds", async () => {
		const create_attempt = await scoped.client.projects.create(TestDataFactory.createRealisticProject());
		expect(create_attempt.ok).toBe(false);
		if (!create_attempt.ok) expect(create_attempt.error.status_code).toBe(403);

		const row_b = await t.client.projects.getById(project_b.id);
		expect(row_b.ok).toBe(true);
		if (!row_b.ok) return;

		const update_other = await fetch_json("/projects", scoped.header, "PATCH", {
			...row_b.value,
			id: project_b.id,
			name: "renamed-by-scope-probe",
		});
		expect(update_other.status).toBe(403);

		const row_a = await t.client.projects.getById(project_a.id);
		expect(row_a.ok).toBe(true);
		if (!row_a.ok) return;
		const update_in_scope = await fetch_json("/projects", scoped.header, "PATCH", {
			...row_a.value,
			id: project_a.id,
			name: "project-a-renamed-in-scope",
		});
		expect(update_in_scope.status).toBe(200);
	});

	test("a legacy unscoped key still writes milestones and goals in project B", async () => {
		const ms = await legacy.client.milestones.create({ project_id: project_b.id, name: "legacy-ms-b" });
		expect(ms.ok).toBe(true);
		if (!ms.ok) return;

		const goal = await legacy.client.goals.create({ milestone_id: milestone_b, name: "legacy-goal-b" });
		expect(goal.ok).toBe(true);
	});

	test("a scoped key cannot mint a key outside its project (no unscoped/cross-project escalation)", async () => {
		const unscoped_mint = await fetch_json("/keys", scoped.header, "POST", { scope: "devpad" });
		expect(unscoped_mint.status).toBe(403);

		const cross_project_mint = await fetch_json("/keys", scoped.header, "POST", {
			scope: "devpad",
			project_id: project_b.id,
		});
		expect(cross_project_mint.status).toBe(403);

		const same_project_mint = await fetch_json("/keys", scoped.header, "POST", {
			scope: "devpad",
			project_id: project_a.id,
		});
		expect(same_project_mint.status).toBe(200);

		const legacy_mint = await fetch_json("/keys", legacy.header, "POST", { scope: "devpad" });
		expect(legacy_mint.status).toBe(200);
	});

	test("a scoped key revokes only keys scoped to its own project, and lists only those", async () => {
		const mint = async (project_id?: string) => {
			const result = await t.client.auth.keys.create({ scope: "devpad", project_id });
			if (!result.ok) throw new Error(`Failed to mint API key: ${result.error.message}`);
			return result.value.key.key.id;
		};
		const other_id = await mint(project_b.id);
		const unscoped_id = await mint(undefined);
		const same_id = await mint(project_a.id);

		const listed = await scoped.client.auth.keys.list();
		expect(listed.ok).toBe(true);
		if (!listed.ok) return;
		expect(listed.value.length).toBeGreaterThan(0);
		expect(listed.value.every((k) => k.project_id === project_a.id)).toBe(true);
		expect(listed.value.some((k) => k.id === same_id)).toBe(true);

		expect((await fetch_json(`/keys/${other_id}`, scoped.header, "DELETE")).status).toBe(403);
		expect((await fetch_json(`/keys/${unscoped_id}`, scoped.header, "DELETE")).status).toBe(403);
		expect((await fetch_json(`/keys/${same_id}`, scoped.header, "DELETE")).status).toBe(200);
	});

	test("a scoped key cannot read account-wide history or write account preferences", async () => {
		expect((await fetch_json("/user/history", scoped.header, "GET")).status).toBe(403);
		const me = await t.client.user.me();
		expect(me.ok).toBe(true);
		if (!me.ok) return;
		const prefs = await fetch_json("/user/preferences", scoped.header, "PATCH", { id: me.value.id, name: "x" });
		expect(prefs.status).toBe(403);
	});

	test("scoped key still reads/writes its own project A unchanged", async () => {
		const read_a = await scoped.client.projects.getById(project_a.id);
		expect(read_a.ok).toBe(true);
	});
});
