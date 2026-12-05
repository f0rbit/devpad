import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Project } from "@devpad/schema";
import type { SessionIntrospectionResult } from "@devpad/schema/contracts";
import { z } from "zod";
import { setupIntegration } from "../shared/base-integration-test";
import { dev_session_introspector } from "../../packages/worker/src/lib/session-introspector.js";
import { TestDataFactory } from "./factories";
import { TEST_BASE_URL, TEST_USER_ID } from "./setup";

/**
 * phase 3 (task 3.4b-1) — project-scope enforcement on the projects /
 * milestones / goals reads, for BOTH scoped principals:
 *
 * - the check principal (`Authorization: Session <token>` via the shared
 *   in-memory introspector), whose scope is the test environment's
 *   allowlist — the "devpad" project slug only;
 * - a project-scoped API key (`api_key_project_id`).
 *
 * Denied single-resource reads answer 404 (never 403 — existence isn't
 * leaked); lists are filtered to the scope. Note check sessions never
 * reach milestones/goals (not on the route allowlist), so those routes are
 * asserted against the scoped API key only.
 */

const BASE = TEST_BASE_URL;

const TOKEN = { check: "check-scope-projects-tok-active" };

const active_check_session = (sub: string): SessionIntrospectionResult => ({
	active: true,
	sub,
	scope: ["check:read"],
	package_ids: [],
	trust_policy_id: "trust_check_scope_projects_test",
	expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
});

const with_auth = (header: string): RequestInit => ({ headers: { Authorization: header } });

const id_list_schema = z.array(z.object({ id: z.string() }));

const read_ids = async (response: Response): Promise<string[]> => {
	const raw: unknown = await response.json();
	return id_list_schema.parse(raw).map((row) => row.id);
};

const t = setupIntegration();

describe("project scope enforcement (task 3.4b-1)", () => {
	let allowlisted: Project;
	let other: Project;
	let milestone_allow = "";
	let milestone_other = "";
	let goal_allow = "";
	let goal_other = "";
	let scoped_key_header = "";

	const check_header = `Session ${TOKEN.check}`;

	beforeAll(async () => {
		const existing_allowlisted = await t.client.projects.getByName("devpad");
		if (existing_allowlisted.ok) {
			// Reuse the row an earlier file (check-principal) seeded this run —
			// creating a second "devpad" row would make the slug ambiguous
			// between `?name=` resolution and the principal's scope map.
			allowlisted = existing_allowlisted.value;
		} else {
			if (existing_allowlisted.error.status_code !== 404)
				throw new Error(`devpad project lookup failed: ${existing_allowlisted.error.message}`);
			const created = await t.client.projects.create(
				TestDataFactory.createRealisticProject(TEST_USER_ID, { project_id: "devpad", name: "devpad" }),
			);
			if (!created.ok) throw new Error(`seed allowlisted project failed: ${created.error.message}`);
			t.cleanup.registerProject(created.value);
			allowlisted = created.value;
		}

		const other_created = await t.client.projects.create(
			TestDataFactory.createRealisticProject(TEST_USER_ID, {
				project_id: "check-scope-other",
				name: "check-scope-other",
			}),
		);
		if (!other_created.ok) throw new Error(`seed other project failed: ${other_created.error.message}`);
		t.cleanup.registerProject(other_created.value);
		other = other_created.value;

		const ms_allow = await t.client.milestones.create({ project_id: allowlisted.id, name: "scope-ms-allow" });
		if (!ms_allow.ok) throw new Error(`seed allowlisted milestone failed: ${ms_allow.error.message}`);
		milestone_allow = ms_allow.value.id;

		const ms_other = await t.client.milestones.create({ project_id: other.id, name: "scope-ms-other" });
		if (!ms_other.ok) throw new Error(`seed other milestone failed: ${ms_other.error.message}`);
		milestone_other = ms_other.value.id;

		const g_allow = await t.client.goals.create({ milestone_id: milestone_allow, name: "scope-goal-allow" });
		if (!g_allow.ok) throw new Error(`seed allowlisted goal failed: ${g_allow.error.message}`);
		goal_allow = g_allow.value.id;

		const g_other = await t.client.goals.create({ milestone_id: milestone_other, name: "scope-goal-other" });
		if (!g_other.ok) throw new Error(`seed other goal failed: ${g_other.error.message}`);
		goal_other = g_other.value.id;

		const key_result = await t.client.auth.keys.create({ scope: "devpad", project_id: allowlisted.id });
		if (!key_result.ok) throw new Error(`mint scoped key failed: ${key_result.error.message}`);
		scoped_key_header = `Bearer ${key_result.value.key.raw_key}`;

		dev_session_introspector().register(TOKEN.check, active_check_session("check-scope-ci"));
	});

	afterAll(async () => {
		await t.cleanup.cleanupAll();
	});

	test("check principal: unscoped list contains the other project, scoped list filters it out", async () => {
		const unscoped = await t.client.projects.list();
		expect(unscoped.ok).toBe(true);
		if (unscoped.ok) expect(unscoped.value.map((p) => p.id)).toContain(other.id);

		const response = await fetch(`${BASE}/projects`, with_auth(check_header));
		expect(response.status).toBe(200);
		expect(await read_ids(response)).not.toContain(other.id);
	});

	test("check principal: allowlisted single reads 200, other project 404", async () => {
		const by_name_allow = await fetch(`${BASE}/projects?name=devpad`, with_auth(check_header));
		expect(by_name_allow.status).toBe(200);

		const by_name_other = await fetch(`${BASE}/projects?name=check-scope-other`, with_auth(check_header));
		expect(by_name_other.status).toBe(404);

		const by_id_allow = await fetch(`${BASE}/projects?id=${allowlisted.id}`, with_auth(check_header));
		expect(by_id_allow.status).toBe(200);

		const by_id_other = await fetch(`${BASE}/projects?id=${other.id}`, with_auth(check_header));
		expect(by_id_other.status).toBe(404);
	});

	test("check principal: graph and view-state reads outside scope are 404", async () => {
		const graph_allow = await fetch(`${BASE}/projects/${allowlisted.id}/graph`, with_auth(check_header));
		expect(graph_allow.status).toBe(200);

		const graph_other = await fetch(`${BASE}/projects/${other.id}/graph`, with_auth(check_header));
		expect(graph_other.status).toBe(404);

		const view_state_allow = await fetch(`${BASE}/projects/${allowlisted.id}/view-state`, with_auth(check_header));
		expect(view_state_allow.status).toBe(200);

		const view_state_other = await fetch(`${BASE}/projects/${other.id}/view-state`, with_auth(check_header));
		expect(view_state_other.status).toBe(404);
	});

	test("project-scoped API key: allowlisted reads 200, other project 404 / filtered", async () => {
		const list = await fetch(`${BASE}/projects`, with_auth(scoped_key_header));
		expect(list.status).toBe(200);
		expect(await read_ids(list)).not.toContain(other.id);

		const by_name_other = await fetch(`${BASE}/projects?name=check-scope-other`, with_auth(scoped_key_header));
		expect(by_name_other.status).toBe(404);

		const by_id_allow = await fetch(`${BASE}/projects?id=${allowlisted.id}`, with_auth(scoped_key_header));
		expect(by_id_allow.status).toBe(200);

		const by_id_other = await fetch(`${BASE}/projects?id=${other.id}`, with_auth(scoped_key_header));
		expect(by_id_other.status).toBe(404);

		const graph_allow = await fetch(`${BASE}/projects/${allowlisted.id}/graph`, with_auth(scoped_key_header));
		expect(graph_allow.status).toBe(200);

		const graph_other = await fetch(`${BASE}/projects/${other.id}/graph`, with_auth(scoped_key_header));
		expect(graph_other.status).toBe(404);

		const view_state_other = await fetch(`${BASE}/projects/${other.id}/view-state`, with_auth(scoped_key_header));
		expect(view_state_other.status).toBe(404);
	});

	test("project-scoped API key: milestone reads outside scope are 404, list filtered", async () => {
		const list = await fetch(`${BASE}/milestones`, with_auth(scoped_key_header));
		expect(list.status).toBe(200);
		expect(await read_ids(list)).not.toContain(milestone_other);

		const find_allow = await fetch(`${BASE}/milestones/${milestone_allow}`, with_auth(scoped_key_header));
		expect(find_allow.status).toBe(200);

		const find_other = await fetch(`${BASE}/milestones/${milestone_other}`, with_auth(scoped_key_header));
		expect(find_other.status).toBe(404);

		const goals_allow = await fetch(`${BASE}/milestones/${milestone_allow}/goals`, with_auth(scoped_key_header));
		expect(goals_allow.status).toBe(200);

		const goals_other = await fetch(`${BASE}/milestones/${milestone_other}/goals`, with_auth(scoped_key_header));
		expect(goals_other.status).toBe(404);
	});

	test("project-scoped API key: goal reads outside scope are 404, list filtered", async () => {
		const list = await fetch(`${BASE}/goals`, with_auth(scoped_key_header));
		expect(list.status).toBe(200);
		expect(await read_ids(list)).not.toContain(goal_other);

		const find_allow = await fetch(`${BASE}/goals/${goal_allow}`, with_auth(scoped_key_header));
		expect(find_allow.status).toBe(200);

		const find_other = await fetch(`${BASE}/goals/${goal_other}`, with_auth(scoped_key_header));
		expect(find_other.status).toBe(404);
	});
});
