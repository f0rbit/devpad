import { Database as BunSqlite } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { inArray } from "drizzle-orm";
import type { Project } from "@devpad/schema";
import { api_keys, pipeline_package, pipeline_run, project as project_table } from "@devpad/schema";
import type { SessionIntrospectionResult } from "@devpad/schema/contracts";
import { createBunDatabase } from "@devpad/schema/database/bun";
import { setupIntegration } from "../shared/base-integration-test";
import { TestDataFactory } from "./factories";
import { dev_session_introspector } from "../../packages/worker/src/lib/session-introspector.js";
import {
	getPipelinesUpstreamCalls,
	pipelines_stub_run,
	pipelinesStubJson,
	resetPipelinesUpstreamCalls,
	setPipelinesStubResponder,
	TEST_BASE_URL,
	TEST_USER_ID,
} from "./setup";

const t = setupIntegration();

/**
 * phase 3 (task 3.4b) — project-scope enforcement on the pipelines proxy,
 * pipelines dashboard, pulse proxy and tags routes, end to end against the
 * shared integration server (in-memory session introspector + in-process
 * orchestrator stub from `./setup.ts`).
 *
 * A `check` principal and a project-scoped API key must see ONLY their
 * allowlisted project: per-item reads outside scope are 404 (never 403),
 * unscoped lists are filtered (packages with no `project_id` are outside
 * any non-null scope), and human-only / legacy-key behaviour is unchanged.
 */

const BASE = TEST_BASE_URL;

/** The test environment's check allowlist (`check_project_names("test")`). */
const ALLOWED_SLUG = "devpad";
const OTHER_SLUG = "check-scope-other";

const ALLOWED_PACKAGE_ID = "pipeline-package_scope_allowed";
const OTHER_PACKAGE_ID = "pipeline-package_scope_other";
const UNLINKED_PACKAGE_ID = "pipeline-package_scope_unlinked";

const CHECK_TOKEN = "check-scope-pipelines-tok";

const active_check_session = (): SessionIntrospectionResult => ({
	active: true,
	sub: "check-ci-scope",
	scope: ["check:read"],
	package_ids: [],
	trust_policy_id: "trust_check_scope_test",
	expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
});

const with_session = (token: string): RequestInit => ({ headers: { Authorization: `Session ${token}` } });
const with_key = (key: string): RequestInit => ({ headers: { Authorization: `Bearer ${key}` } });

const upstream_calls_for = (path_fragment: string) =>
	getPipelinesUpstreamCalls().filter((call) => call.path.includes(path_fragment));

const open_test_db = () => {
	const db_path = process.env.DATABASE_FILE;
	if (!db_path) throw new Error("DATABASE_FILE not set — integration setup must run first");
	const sqlite = new BunSqlite(db_path);
	return {
		db: createBunDatabase(sqlite),
		close: () => {
			sqlite.close();
		},
	};
};

const stub_grant = (package_id: string): Record<string, unknown> => ({
	id: `pipeline-grant_scope_${package_id}`,
	package_id,
	stage_name: "production",
	scope: "anthropic:messages",
	granted_by: null,
	granted_at: null,
	auto_approved: false,
	created_at: "2026-01-01T00:00:00.000Z",
	updated_at: "2026-01-01T00:00:00.000Z",
	deleted: false,
	created_by: "user",
	modified_by: "user",
	protected: false,
});

const stub_package = (id: string, project_id: string | null): Record<string, unknown> => ({
	id,
	owner_id: TEST_USER_ID,
	name: `scope-${id}`,
	repo_url: null,
	default_template_ref: null,
	script_name_overrides: null,
	project_id,
	deploy_mode: "orchestrated",
	external_target: null,
	created_at: "2026-01-01T00:00:00.000Z",
	updated_at: "2026-01-01T00:00:00.000Z",
	deleted: false,
	created_by: "user",
	modified_by: "user",
	protected: false,
});

describe("project scope on pipelines/pulse/tags (task 3.4b)", () => {
	let allowed_project: Project;
	let other_project: Project;
	let allowed_run_id = "";
	let other_run_id = "";
	let scoped_key = "";
	let legacy_key = "";

	beforeAll(async () => {
		const create_project = async (project_id: string) => {
			const draft = TestDataFactory.createRealisticProject(TEST_USER_ID, { project_id, name: project_id });
			const result = await t.client.projects.create(draft);
			if (!result.ok) throw new Error(`seed project failed: ${result.error.message}`);
			return result.value;
		};
		allowed_project = await create_project(ALLOWED_SLUG);
		other_project = await create_project(OTHER_SLUG);

		{
			const { db, close } = open_test_db();
			await db.insert(pipeline_package).values([
				{ id: ALLOWED_PACKAGE_ID, owner_id: TEST_USER_ID, name: "scope-allowed", project_id: allowed_project.id },
				{ id: OTHER_PACKAGE_ID, owner_id: TEST_USER_ID, name: "scope-other", project_id: other_project.id },
				{ id: UNLINKED_PACKAGE_ID, owner_id: TEST_USER_ID, name: "scope-unlinked", project_id: null },
			]);
			const inserted_runs = await db
				.insert(pipeline_run)
				.values([
					{
						package_id: ALLOWED_PACKAGE_ID,
						version_set_id: "vs_scope_allowed",
						shape: "gradual",
						resolved_rollout: { type: "atomic" },
						resolved_gates: {},
					},
					{
						package_id: OTHER_PACKAGE_ID,
						version_set_id: "vs_scope_other",
						shape: "gradual",
						resolved_rollout: { type: "atomic" },
						resolved_gates: {},
					},
				])
				.returning({ id: pipeline_run.id, package_id: pipeline_run.package_id });
			close();

			allowed_run_id = inserted_runs.find((r) => r.package_id === ALLOWED_PACKAGE_ID)?.id ?? "";
			other_run_id = inserted_runs.find((r) => r.package_id === OTHER_PACKAGE_ID)?.id ?? "";
			if (allowed_run_id === "" || other_run_id === "") throw new Error("run fixtures missing");
		}

		dev_session_introspector().register(CHECK_TOKEN, active_check_session());

		const mint_key = async (project_id?: string): Promise<string> => {
			const result = await t.client.auth.keys.create({ scope: "devpad", project_id });
			if (!result.ok) throw new Error(`Failed to mint API key: ${result.error.message}`);
			return result.value.key.raw_key;
		};
		scoped_key = await mint_key(allowed_project.id);
		legacy_key = await mint_key();
	});

	afterAll(async () => {
		if (!process.env.DATABASE_FILE) return;
		const { db, close } = open_test_db();
		const package_ids = [ALLOWED_PACKAGE_ID, OTHER_PACKAGE_ID, UNLINKED_PACKAGE_ID];
		await db.delete(pipeline_run).where(inArray(pipeline_run.package_id, package_ids));
		await db.delete(pipeline_package).where(inArray(pipeline_package.id, package_ids));
		await db.delete(api_keys).where(inArray(api_keys.project_id, [allowed_project.id, other_project.id]));
		await db.delete(project_table).where(inArray(project_table.id, [allowed_project.id, other_project.id]));
		close();
	});

	/* ─── check principal ─────────────────────────────────────────── */

	test("check: allowlisted per-item reads succeed and forward with the check channel", async () => {
		resetPipelinesUpstreamCalls();

		const run = await fetch(`${BASE}/runs/${allowed_run_id}`, with_session(CHECK_TOKEN));
		expect(run.status).toBe(200);

		const events = await fetch(`${BASE}/runs/${allowed_run_id}/events`, with_session(CHECK_TOKEN));
		expect(events.status).toBe(200);

		const dispatches = await fetch(`${BASE}/runs/${allowed_run_id}/dispatches`, with_session(CHECK_TOKEN));
		expect(dispatches.status).toBe(200);

		const pkg = await fetch(`${BASE}/packages/${ALLOWED_PACKAGE_ID}`, with_session(CHECK_TOKEN));
		expect(pkg.status).toBe(200);

		const dashboard = await fetch(
			`${BASE}/pipelines/dashboard?project_id=${allowed_project.id}`,
			with_session(CHECK_TOKEN),
		);
		expect(dashboard.status).toBe(200);

		const runs_list = await fetch(`${BASE}/runs`, with_session(CHECK_TOKEN));
		expect(runs_list.status).toBe(200);

		const calls = upstream_calls_for("/runs/");
		expect(calls.length).toBeGreaterThan(0);
		for (const call of calls) {
			expect(call.actor).toBe(TEST_USER_ID);
			expect(call.actor_channel).toBe("check");
		}
	});

	test("check: unconfigured pulse degrades 503 for the allowlisted project, never 403/404", async () => {
		const summary = await fetch(`${BASE}/pulse/summary/${allowed_project.id}`, with_session(CHECK_TOKEN));
		expect(summary.status).toBe(503);
	});

	test("check: outside-scope reads are 404 and never forwarded", async () => {
		resetPipelinesUpstreamCalls();

		const responses = await Promise.all([
			fetch(`${BASE}/runs/${other_run_id}`, with_session(CHECK_TOKEN)),
			fetch(`${BASE}/packages/${OTHER_PACKAGE_ID}`, with_session(CHECK_TOKEN)),
			// The unlinked package has no project to match — outside any
			// non-null scope, including the check principal's.
			fetch(`${BASE}/packages/${UNLINKED_PACKAGE_ID}`, with_session(CHECK_TOKEN)),
			fetch(`${BASE}/runs?package_id=${OTHER_PACKAGE_ID}`, with_session(CHECK_TOKEN)),
			fetch(`${BASE}/pipelines/dashboard?project_id=${other_project.id}`, with_session(CHECK_TOKEN)),
			fetch(`${BASE}/pulse/summary/${other_project.id}`, with_session(CHECK_TOKEN)),
			fetch(`${BASE}/packages?project_id=${other_project.id}`, with_session(CHECK_TOKEN)),
		]);
		for (const response of responses) expect(response.status).toBe(404);

		expect(upstream_calls_for("/runs/").length).toBe(0);
		expect(upstream_calls_for("/packages").length).toBe(0);
	});

	test("check: unscoped run and package lists are filtered to in-scope packages", async () => {
		setPipelinesStubResponder(({ pathname }) => {
			if (pathname === "/runs")
				return pipelinesStubJson([
					{ ...pipelines_stub_run(), package_id: ALLOWED_PACKAGE_ID },
					{ ...pipelines_stub_run(), id: "pipeline-run_scope_other", package_id: OTHER_PACKAGE_ID },
				]);
			if (pathname === "/packages")
				return pipelinesStubJson([
					stub_package(ALLOWED_PACKAGE_ID, allowed_project.id),
					stub_package(OTHER_PACKAGE_ID, other_project.id),
					stub_package(UNLINKED_PACKAGE_ID, null),
				]);
			return null;
		});
		try {
			const runs = await fetch(`${BASE}/runs`, with_session(CHECK_TOKEN));
			expect(runs.status).toBe(200);
			const run_rows: unknown = await runs.json();
			expect(run_rows).toHaveLength(1);
			if (Array.isArray(run_rows)) {
				expect(run_rows.at(0)).toMatchObject({ package_id: ALLOWED_PACKAGE_ID });
			}

			const packages = await fetch(`${BASE}/packages`, with_session(CHECK_TOKEN));
			expect(packages.status).toBe(200);
			const package_rows: unknown = await packages.json();
			expect(package_rows).toHaveLength(1);
			if (Array.isArray(package_rows)) {
				expect(package_rows.at(0)).toMatchObject({ id: ALLOWED_PACKAGE_ID });
			}
		} finally {
			setPipelinesStubResponder(null);
		}
	});

	/* ─── project-scoped API key ──────────────────────────────────── */

	test("scoped key: in-scope reads succeed", async () => {
		const run = await fetch(`${BASE}/runs/${allowed_run_id}`, with_key(scoped_key));
		expect(run.status).toBe(200);

		const dashboard = await fetch(`${BASE}/pipelines/dashboard?project_id=${allowed_project.id}`, with_key(scoped_key));
		expect(dashboard.status).toBe(200);

		// Pulse is unconfigured in the test env — degraded 503, not denied.
		const summary = await fetch(`${BASE}/pulse/summary/${allowed_project.id}`, with_key(scoped_key));
		expect(summary.status).toBe(503);

		const packages_for_project = await fetch(`${BASE}/packages?project_id=${allowed_project.id}`, with_key(scoped_key));
		expect(packages_for_project.status).toBe(200);
	});

	test("scoped key: outside-scope reads are 404, unlinked package invisible, tags fail closed", async () => {
		resetPipelinesUpstreamCalls();

		const responses = await Promise.all([
			fetch(`${BASE}/runs/${other_run_id}`, with_key(scoped_key)),
			fetch(`${BASE}/packages/${OTHER_PACKAGE_ID}`, with_key(scoped_key)),
			fetch(`${BASE}/packages/${UNLINKED_PACKAGE_ID}`, with_key(scoped_key)),
			fetch(`${BASE}/runs?package_id=${OTHER_PACKAGE_ID}`, with_key(scoped_key)),
			fetch(`${BASE}/pipelines/dashboard?project_id=${other_project.id}`, with_key(scoped_key)),
			fetch(`${BASE}/pulse/summary/${other_project.id}`, with_key(scoped_key)),
			fetch(`${BASE}/packages?project_id=${other_project.id}`, with_key(scoped_key)),
			// Tags are user-level rows with no project linkage — fail closed.
			fetch(`${BASE}/tags`, with_key(scoped_key)),
		]);
		for (const response of responses) expect(response.status).toBe(404);

		expect(upstream_calls_for("/runs/").length).toBe(0);
		expect(upstream_calls_for("/packages").length).toBe(0);
	});

	test("scoped key: unscoped run, grant and package lists are filtered to in-scope packages", async () => {
		setPipelinesStubResponder(({ pathname }) => {
			if (pathname === "/runs")
				return pipelinesStubJson([
					{ ...pipelines_stub_run(), package_id: ALLOWED_PACKAGE_ID },
					{ ...pipelines_stub_run(), id: "pipeline-run_scope_other", package_id: OTHER_PACKAGE_ID },
				]);
			if (pathname === "/grants")
				return pipelinesStubJson([stub_grant(ALLOWED_PACKAGE_ID), stub_grant(OTHER_PACKAGE_ID)]);
			if (pathname === "/packages")
				return pipelinesStubJson([
					stub_package(ALLOWED_PACKAGE_ID, allowed_project.id),
					stub_package(OTHER_PACKAGE_ID, other_project.id),
					stub_package(UNLINKED_PACKAGE_ID, null),
				]);
			return null;
		});
		try {
			const runs = await fetch(`${BASE}/runs`, with_key(scoped_key));
			expect(runs.status).toBe(200);
			const run_rows: unknown = await runs.json();
			expect(run_rows).toHaveLength(1);
			if (Array.isArray(run_rows)) {
				expect(run_rows.at(0)).toMatchObject({ package_id: ALLOWED_PACKAGE_ID });
			}

			const grants = await fetch(`${BASE}/grants`, with_key(scoped_key));
			expect(grants.status).toBe(200);
			const grant_rows: unknown = await grants.json();
			expect(grant_rows).toHaveLength(1);
			if (Array.isArray(grant_rows)) {
				expect(grant_rows.at(0)).toMatchObject({ package_id: ALLOWED_PACKAGE_ID });
			}

			const packages = await fetch(`${BASE}/packages`, with_key(scoped_key));
			expect(packages.status).toBe(200);
			const package_rows: unknown = await packages.json();
			expect(package_rows).toHaveLength(1);
			if (Array.isArray(package_rows)) {
				expect(package_rows.at(0)).toMatchObject({ id: ALLOWED_PACKAGE_ID });
			}
		} finally {
			setPipelinesStubResponder(null);
		}
	});

	test("scoped key: human-only paths still answer 403 human_approval_required", async () => {
		resetPipelinesUpstreamCalls();
		const approve = await fetch(`${BASE}/runs/${allowed_run_id}/approve`, {
			method: "POST",
			headers: { Authorization: `Bearer ${scoped_key}`, "content-type": "application/json" },
			body: JSON.stringify({ stage_name: "production", decision: "approved" }),
		});
		expect(approve.status).toBe(403);
		const body: unknown = await approve.json();
		expect(body).toMatchObject({ error: "human_approval_required" });
		expect(upstream_calls_for("/approve").length).toBe(0);
	});

	/* ─── legacy null-scope key unaffected ────────────────────────── */

	test("legacy key: reads any owned package (including the unlinked one) and lists tags", async () => {
		const run_allowed = await fetch(`${BASE}/runs/${allowed_run_id}`, with_key(legacy_key));
		expect(run_allowed.status).toBe(200);

		const run_other = await fetch(`${BASE}/runs/${other_run_id}`, with_key(legacy_key));
		expect(run_other.status).toBe(200);

		const pkg_unlinked = await fetch(`${BASE}/packages/${UNLINKED_PACKAGE_ID}`, with_key(legacy_key));
		expect(pkg_unlinked.status).toBe(200);

		const tags = await fetch(`${BASE}/tags`, with_key(legacy_key));
		expect(tags.status).toBe(200);
	});
});
