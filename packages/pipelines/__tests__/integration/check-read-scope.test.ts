/**
 * @module pipelines/__tests__/integration/check-read-scope
 *
 * The read-only-principal guarantee for the orchestrator side of the
 * `check` identity (verification-hardening 3.3): `check:read` is a
 * session scope, but NO mutating route accepts it. Every mutating
 * route is enumerated here; a session holding ONLY `["check:read"]`
 * (bound to the seeded package) must get a 403 from every one of them.
 *
 * The exact 403 code differs per route (insufficient_scope,
 * human_approval_required, forbidden) — all are 403, which is what
 * matters: no mutating path can be driven by a read-only session.
 */

import { describe, expect, test } from "bun:test";
import type { OidcAudit } from "@devpad/core/services/pipelines";
import type { Database } from "@devpad/schema/database/types";
import { pipeline_run } from "@devpad/schema/database/schema";
import { eq } from "drizzle-orm";
import { create_memory_backend } from "@f0rbit/corpus";
import type { AuthError, AuthIdentity } from "../../src/auth";
import { is_bearer_valid, parse_bearer_header } from "../../src/auth";
import type { AuthGate, PulseEmitterLite, RoutesDeps } from "../../src/routes";
import { make_routes } from "../../src/routes";
import {
	create_test_db,
	default_manifest,
	seed_package,
	seed_session_policy,
	seed_user,
	TEST_ADMIN_TOKEN,
	TEST_OPERATORS,
} from "./helpers";

const CHECK_READ_TOKEN = "fake.check-read.session-token";

const SEEDED_PACKAGE_ID = "pipeline-package_check-read";
const SEEDED_RUN_ID = "pipeline-run_check-read";

const oidc_audit: OidcAudit = {
	sub: "repo:f0rbit/devpad:ref:refs/tags/v2.6.11",
	repository: "f0rbit/devpad",
	ref: "refs/tags/v2.6.11",
	sha: "abc1234",
	run_id: "12345",
	actor: "ci-bot",
};

const auth_gate: AuthGate<AuthIdentity> = {
	check: async (request) => {
		const header = request.headers.get("authorization");
		const token = parse_bearer_header(header);
		if (token === null) {
			return { ok: false as const, error: { code: "unauthorized" as const, message: "no bearer" } satisfies AuthError };
		}
		if (is_bearer_valid(header, CHECK_READ_TOKEN)) {
			return {
				ok: true as const,
				value: {
					kind: "session" as const,
					scope: ["check:read"],
					package_ids: [SEEDED_PACKAGE_ID],
					trust_policy_id: "tp-check-read",
					oidc: oidc_audit,
				},
			};
		}
		if (is_bearer_valid(header, TEST_ADMIN_TOKEN)) {
			return { ok: true as const, value: { kind: "admin" as const, reason: "pipelines_token" as const } };
		}
		return { ok: false as const, error: { code: "unauthorized" as const, message: "bad token" } satisfies AuthError };
	},
};

const seed_run = async (db: Database): Promise<void> => {
	const now = new Date().toISOString();
	await db.insert(pipeline_run).values({
		id: SEEDED_RUN_ID,
		package_id: SEEDED_PACKAGE_ID,
		version_set_id: "vs_v1",
		shape: "atomic",
		kind: "deploy",
		status: "queued",
		current_stage: "staging",
		resolved_rollout: { type: "atomic" },
		resolved_gates: {},
		forced_atomic_reason: null,
		started_at: now,
		finished_at: null,
		created_at: now,
		updated_at: now,
		created_by: "api",
		modified_by: "api",
		protected: false,
		deleted: false,
	});
};

const build_setup = async (): Promise<{ app: ReturnType<typeof make_routes>; db: Database }> => {
	const db = create_test_db();
	const u = await seed_user(db);
	await seed_session_policy(db, u.id, "tp-check-read");
	await seed_package(db, u.id, { id: SEEDED_PACKAGE_ID });
	await seed_run(db);
	const deps: RoutesDeps = {
		db,
		operators: TEST_OPERATORS,
		do_router: { get: () => ({ fetch: async () => new Response("", { status: 500 }) }) },
		manifests: { get: async () => default_manifest },
		templates: { resolve: async () => null },
		lineage: { previous: async () => null },
		backend: create_memory_backend(),
		auth: auth_gate,
		pulse: { emit: async () => undefined } satisfies PulseEmitterLite,
	};
	return { app: make_routes(() => deps), db };
};

const session_headers = (): Record<string, string> => ({ authorization: `Bearer ${CHECK_READ_TOKEN}` });

const post = async (app: ReturnType<typeof make_routes>, path: string, body?: unknown): Promise<Response> =>
	await app.fetch(
		new Request(`http://run.local${path}`, {
			method: "POST",
			headers: { "content-type": "application/json", ...session_headers() },
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		}),
	);

const patch = async (app: ReturnType<typeof make_routes>, path: string, body: unknown): Promise<Response> =>
	await app.fetch(
		new Request(`http://run.local${path}`, {
			method: "PATCH",
			headers: { "content-type": "application/json", ...session_headers() },
			body: JSON.stringify(body),
		}),
	);

const remove = async (app: ReturnType<typeof make_routes>, path: string): Promise<Response> =>
	await app.fetch(new Request(`http://run.local${path}`, { method: "DELETE", headers: session_headers() }));

const expect_403 = async (res: Response, route: string): Promise<void> => {
	expect(res.status, `${route} must reject a check:read-only session with 403`).toBe(403);
	const raw: unknown = await res.json();
	const error = (raw as { ok: boolean; error?: { code?: string } }).error;
	expect(error?.code, `${route} 403 error code`).toBeDefined();
};

const COMMIT_SHA = "a".repeat(40);

describe("check:read-only session — every mutating route returns 403", () => {
	test("POST /runs", async () => {
		const { app } = await build_setup();
		await expect_403(await post(app, "/runs", { package_id: SEEDED_PACKAGE_ID, commit_sha: COMMIT_SHA }), "POST /runs");
	});

	test("POST /runs/:id/events", async () => {
		const { app } = await build_setup();
		await expect_403(
			await post(app, `/runs/${SEEDED_RUN_ID}/events`, {
				stage_name: "production",
				kind: "deploy_started",
				payload: { sha: COMMIT_SHA },
				idempotency_key: crypto.randomUUID(),
			}),
			"POST /runs/:id/events",
		);
	});

	test("POST /runs/:id/approve", async () => {
		const { app } = await build_setup();
		await expect_403(
			await post(app, `/runs/${SEEDED_RUN_ID}/approve`, { stage_name: "production", decision: "Approve" }),
			"POST /runs/:id/approve",
		);
	});

	test("POST /runs/:id/redispatch", async () => {
		const { app } = await build_setup();
		await expect_403(await post(app, `/runs/${SEEDED_RUN_ID}/redispatch`), "POST /runs/:id/redispatch");
	});

	test("POST /runs/:id/cancel", async () => {
		const { app } = await build_setup();
		await expect_403(await post(app, `/runs/${SEEDED_RUN_ID}/cancel`), "POST /runs/:id/cancel");
	});

	test("POST /runs/:id/rollback", async () => {
		const { app } = await build_setup();
		await expect_403(await post(app, `/runs/${SEEDED_RUN_ID}/rollback`), "POST /runs/:id/rollback");
	});

	test("POST /grants", async () => {
		const { app } = await build_setup();
		await expect_403(
			await post(app, "/grants", { package_id: SEEDED_PACKAGE_ID, stage_name: "production", scope: "test:scope" }),
			"POST /grants",
		);
	});

	test("POST /grants/:id/approve", async () => {
		const { app } = await build_setup();
		await expect_403(await post(app, "/grants/grant_x/approve"), "POST /grants/:id/approve");
	});

	test("POST /grants/:id/deny", async () => {
		const { app } = await build_setup();
		await expect_403(await post(app, "/grants/grant_x/deny"), "POST /grants/:id/deny");
	});

	test("POST /packages", async () => {
		const { app } = await build_setup();
		await expect_403(
			await post(app, "/packages", { id: "pipeline-package_new", name: "new", owner_id: "user_test" }),
			"POST /packages",
		);
	});

	test("PATCH /packages/:id", async () => {
		const { app } = await build_setup();
		await expect_403(await patch(app, `/packages/${SEEDED_PACKAGE_ID}`, { repo_url: null }), "PATCH /packages/:id");
	});

	test("DELETE /packages/:id", async () => {
		const { app } = await build_setup();
		await expect_403(await remove(app, `/packages/${SEEDED_PACKAGE_ID}`), "DELETE /packages/:id");
	});

	test("POST /oidc-trust", async () => {
		const { app } = await build_setup();
		await expect_403(
			await post(app, "/oidc-trust", {
				owner_id: "user_test",
				github_owner: "f0rbit",
				expected_audience: "https://devpad-pipelines.dev-818.workers.dev",
			}),
			"POST /oidc-trust",
		);
	});

	test("PATCH /oidc-trust/:id", async () => {
		const { app } = await build_setup();
		await expect_403(await patch(app, "/oidc-trust/policy_x", {}), "PATCH /oidc-trust/:id");
	});

	test("DELETE /oidc-trust/:id", async () => {
		const { app } = await build_setup();
		await expect_403(await remove(app, "/oidc-trust/policy_x"), "DELETE /oidc-trust/:id");
	});

	test("POST /analysis-templates", async () => {
		const { app } = await build_setup();
		await expect_403(
			await post(app, "/analysis-templates", {
				owner_id: "user_test",
				name: "template",
				threshold_dsl: "error_rate < 1",
				window_ms: 3600000,
			}),
			"POST /analysis-templates",
		);
	});

	test("PATCH /analysis-templates/:id", async () => {
		const { app } = await build_setup();
		await expect_403(await patch(app, "/analysis-templates/template_x", {}), "PATCH /analysis-templates/:id");
	});

	test("DELETE /analysis-templates/:id", async () => {
		const { app } = await build_setup();
		await expect_403(await remove(app, "/analysis-templates/template_x"), "DELETE /analysis-templates/:id");
	});

	test("POST /artifacts/blob", async () => {
		const { app } = await build_setup();
		const res = await app.fetch(
			new Request("http://run.local/artifacts/blob", {
				method: "POST",
				headers: { ...session_headers(), "x-store-id": "test-store", "content-length": "0" },
			}),
		);
		await expect_403(res, "POST /artifacts/blob");
	});

	test("POST /artifacts/version-set", async () => {
		const { app } = await build_setup();
		// git_sha must be exactly 40 chars for the manifest schema — a
		// shorter fixture would 400 `invalid_manifest` before the scope
		// check even runs.
		const manifest = { ...default_manifest, git_sha: "a".repeat(40) };
		await expect_403(await post(app, "/artifacts/version-set", manifest), "POST /artifacts/version-set");
	});
});

describe("check:read-only session — read routes stay usable", () => {
	test("GET /runs/:id is allowed (scope-less read)", async () => {
		const { app } = await build_setup();
		const res = await app.fetch(new Request(`http://run.local/runs/${SEEDED_RUN_ID}`, { headers: session_headers() }));
		expect(res.status).toBe(200);
	});

	test("run row is untouched after the 403 wave (status still queued)", async () => {
		const { app, db } = await build_setup();
		await expect_403(await post(app, `/runs/${SEEDED_RUN_ID}/cancel`), "POST /runs/:id/cancel");
		const rows = await db.select().from(pipeline_run).where(eq(pipeline_run.id, SEEDED_RUN_ID));
		expect(rows[0].status).toBe("queued");
	});
});
