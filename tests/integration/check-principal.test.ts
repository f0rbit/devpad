import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database as BunSqlite } from "bun:sqlite";
import type { ApiClient } from "@devpad/api";
import type { SessionIntrospectionResult } from "@devpad/schema/contracts";
import { createBunDatabase, migrateBunDatabase } from "@devpad/schema/database/bun";
import { createApi } from "../../packages/worker/src/index.js";
import { dev_session_introspector } from "../../packages/worker/src/lib/session-introspector.js";
import type { AppConfig, OAuthSecrets } from "../../packages/worker/src/bindings.js";
import { TestDataFactory } from "./factories";
import { getSharedApiClient, TEST_USER_ID } from "./setup";
import { CleanupManager } from "../shared/cleanup-manager";
import { createUserSessionCookie } from "../shared/test-utils";

/**
 * phase 3 (task 3.4a) — the read-only `check` principal end to end against
 * the shared integration server (whose `dev.ts` wires the in-memory
 * introspector). Deny-by-default route allowlist, GET-only, 401 on
 * expired/wrong-scope sessions, 401 (never 500) on an unbound
 * introspector, and unchanged Bearer/cookie precedence.
 *
 * Cross-project scope enforcement is 3.4b — deliberately NOT asserted here.
 */

const BASE = "http://localhost:3001/api/v1";

const active_check_session = (sub: string, scope: readonly string[] = ["check:read"]): SessionIntrospectionResult => ({
	active: true,
	sub,
	scope: [...scope],
	package_ids: [],
	trust_policy_id: "trust_check_test",
	expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
});

const with_session = (token: string): RequestInit => ({ headers: { Authorization: `Session ${token}` } });

const session_body = async (response: Response): Promise<unknown> => {
	const raw: unknown = await response.json();
	return raw;
};

describe("check principal (task 3.4a)", () => {
	const ctx: { client: ApiClient; cleanup: CleanupManager } = {
		client: null as unknown as ApiClient,
		cleanup: null as unknown as CleanupManager,
	};
	let devpad_project_id = "";

	// One canonical token per scenario — the introspection cache is keyed by
	// token hash with a ≤60s TTL, so distinct tokens keep the cache from
	// hiding a scenario's expected outcome behind an earlier request's answer.
	const TOKEN = {
		check: "check-principal-tok-active",
		cache: "check-principal-tok-cache",
		wrong_scope: "check-principal-tok-wrong-scope",
		expired: "check-principal-tok-expired",
	};

	beforeAll(async () => {
		ctx.client = await getSharedApiClient();
		ctx.cleanup = new CleanupManager(ctx.client);

		const create_project = async (project_id: string) => {
			const draft = TestDataFactory.createRealisticProject(TEST_USER_ID, { project_id, name: project_id });
			const result = await ctx.client.projects.create(draft);
			if (!result.ok) throw new Error(`seed project failed: ${result.error.message}`);
			ctx.cleanup.registerProject(result.value);
			return result.value;
		};
		devpad_project_id = (await create_project("devpad")).id;

		const introspector = dev_session_introspector();
		introspector.register(TOKEN.check, active_check_session("check-ci"));
		introspector.register(TOKEN.cache, active_check_session("check-ci"));
		introspector.register(TOKEN.wrong_scope, active_check_session("check-ci", ["runs:events"]));
		introspector.register(TOKEN.expired, { active: false, reason: "token_expired" });
	});

	afterAll(async () => {
		await ctx.cleanup.cleanupAll();
	});

	test("allowlisted GET reads succeed", async () => {
		const list = await fetch(`${BASE}/projects`, with_session(TOKEN.check));
		expect(list.status).toBe(200);

		const by_name = await fetch(`${BASE}/projects?name=devpad`, with_session(TOKEN.check));
		expect(by_name.status).toBe(200);

		const graph = await fetch(`${BASE}/projects/${devpad_project_id}/graph`, with_session(TOKEN.check));
		expect(graph.status).toBe(200);

		const tasks = await fetch(`${BASE}/tasks?project=${devpad_project_id}`, with_session(TOKEN.check));
		expect(tasks.status).toBe(200);

		const docs = await fetch(`${BASE}/docs?project_id=${devpad_project_id}`, with_session(TOKEN.check));
		expect(docs.status).toBe(200);

		const dashboard = await fetch(
			`${BASE}/pipelines/dashboard?project_id=${devpad_project_id}`,
			with_session(TOKEN.check),
		);
		expect(dashboard.status).toBe(200);

		const packages = await fetch(`${BASE}/packages?project_id=${devpad_project_id}`, with_session(TOKEN.check));
		expect(packages.status).toBe(200);

		const runs = await fetch(`${BASE}/runs`, with_session(TOKEN.check));
		expect(runs.status).toBe(200);
	});

	test("pulse summary is allowlisted and degrades 503 (unconfigured), never 403", async () => {
		const summary = await fetch(`${BASE}/pulse/summary/${devpad_project_id}`, with_session(TOKEN.check));
		expect(summary.status).toBe(503);
	});

	test("any non-GET/HEAD is 403 check_principal_read_only before routing", async () => {
		const post_task = await fetch(`${BASE}/tasks`, {
			method: "POST",
			headers: { Authorization: `Session ${TOKEN.check}`, "Content-Type": "application/json" },
			body: JSON.stringify({ title: "nope" }),
		});
		expect(post_task.status).toBe(403);
		expect(await session_body(post_task)).toEqual({ error: "check_principal_read_only" });

		const patch_project = await fetch(`${BASE}/projects`, {
			method: "PATCH",
			headers: { Authorization: `Session ${TOKEN.check}`, "Content-Type": "application/json" },
			body: JSON.stringify({ name: "nope" }),
		});
		expect(patch_project.status).toBe(403);

		const delete_key = await fetch(`${BASE}/keys/some-id`, {
			method: "DELETE",
			...with_session(TOKEN.check),
		});
		expect(delete_key.status).toBe(403);
	});

	test("pipelines approve / grant decisions / redispatch / run creation are 403", async () => {
		const responses = await Promise.all([
			fetch(`${BASE}/runs/${devpad_project_id}/approve`, { method: "POST", ...with_session(TOKEN.check) }),
			fetch(`${BASE}/grants/some-id/approve`, { method: "POST", ...with_session(TOKEN.check) }),
			fetch(`${BASE}/grants/some-id/deny`, { method: "POST", ...with_session(TOKEN.check) }),
			fetch(`${BASE}/runs/${devpad_project_id}/redispatch`, { method: "POST", ...with_session(TOKEN.check) }),
			fetch(`${BASE}/runs`, {
				method: "POST",
				headers: { Authorization: `Session ${TOKEN.check}`, "Content-Type": "application/json" },
				body: JSON.stringify({ package_id: "pipeline-package_stub" }),
			}),
		]);
		for (const response of responses) {
			expect(response.status).toBe(403);
			expect(await session_body(response)).toEqual({ error: "check_principal_read_only" });
		}
	});

	test("non-allowlisted GET routes are 403 check_principal_route_denied", async () => {
		const denied_paths = [
			"/keys",
			"/grants",
			"/hooks",
			"/user/me",
			"/admin/verify-fold",
			`/projects/${devpad_project_id}/history`,
			`/projects/${devpad_project_id}/milestones`,
			"/tasks/ready",
		];
		for (const path of denied_paths) {
			const response = await fetch(`${BASE}${path}`, with_session(TOKEN.check));
			expect(response.status).toBe(403);
			expect(await session_body(response)).toEqual({ error: "check_principal_route_denied" });
		}
	});

	test("expired session is 401, wrong-scope session is 401", async () => {
		const expired = await fetch(`${BASE}/projects`, with_session(TOKEN.expired));
		expect(expired.status).toBe(401);
		expect(await session_body(expired)).toEqual({ error: "check_principal_denied" });

		const wrong_scope = await fetch(`${BASE}/projects`, with_session(TOKEN.wrong_scope));
		expect(wrong_scope.status).toBe(401);
		expect(await session_body(wrong_scope)).toEqual({ error: "check_principal_denied" });
	});

	test("unknown session token is 401", async () => {
		const response = await fetch(`${BASE}/projects`, with_session("check-principal-tok-never-registered"));
		expect(response.status).toBe(401);
	});

	test("introspection is cached ≤60s per token", async () => {
		const introspector = dev_session_introspector();
		const before = introspector.introspect_calls;
		const first = await fetch(`${BASE}/projects`, with_session(TOKEN.cache));
		const second = await fetch(`${BASE}/projects`, with_session(TOKEN.cache));
		expect(first.status).toBe(200);
		expect(second.status).toBe(200);
		expect(introspector.introspect_calls).toBe(before + 1);
	});

	test("Session scheme outranks cookie; cookie-only auth still works", async () => {
		const cookie_header = await createUserSessionCookie(`${process.cwd()}/database/test.db`);

		const cookie_only = await fetch(`${BASE}/keys`, { headers: { Cookie: cookie_header } });
		expect(cookie_only.status).toBe(200);

		const session_wins = await fetch(`${BASE}/keys`, {
			headers: { Cookie: cookie_header, Authorization: `Session ${TOKEN.check}` },
		});
		expect(session_wins.status).toBe(403);
		expect(await session_body(session_wins)).toEqual({ error: "check_principal_route_denied" });
	});

	test("a forged X-Auth-User header without a valid session never becomes a principal", async () => {
		const forged = await fetch(`${BASE}/projects`, {
			headers: {
				"X-Auth-User": JSON.stringify({ id: TEST_USER_ID, github_id: 1, name: "victim", task_view: "list" }),
				"X-Auth-Session-Id": "forged",
			},
		});
		expect(forged.status).toBe(401);
	});
});

describe("unbound introspector (task 3.4a)", () => {
	test("Session request answers 401 check_principal_unavailable, never 500", async () => {
		const sqlite = new BunSqlite(":memory:");
		migrateBunDatabase(sqlite);
		const db = createBunDatabase(sqlite);
		const config: AppConfig = {
			environment: "test",
			api_url: "http://localhost:8787",
			frontend_url: "http://localhost:3000",
			jwt_secret: "jwt",
			encryption_key: "key",
		};
		const oauth_secrets: OAuthSecrets = {
			github_client_id: "id",
			github_client_secret: "secret",
			reddit_client_id: "id",
			reddit_client_secret: "secret",
			twitter_client_id: "id",
			twitter_client_secret: "secret",
		};
		const api = createApi({ db, config, oauth_secrets });
		const noop_ctx: ExecutionContext = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} };

		const response = await api.fetch(
			new Request("http://localhost/api/v1/projects", { headers: { Authorization: "Session whatever" } }),
			{},
			noop_ctx,
		);
		expect(response.status).toBe(401);
		expect(await session_body(response)).toEqual({ error: "check_principal_unavailable" });
	});
});
