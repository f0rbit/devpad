import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import { pipeline_grant, pipeline_package, pipeline_run, project, user as user_table } from "@devpad/schema";
import { pipelines_dashboard_wire } from "@devpad/schema/pipelines";
import { has_test_db, open_test_db } from "../shared/test-db";
import { createUserSessionCookie } from "../shared/test-utils";
import { setupIntegration } from "../shared/base-integration-test";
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
 * Issue #156 — server-to-server pipelines proxy on the main worker.
 *
 * Every `client.pipelines.*` call resolves against the devpad base URL and
 * is proxied (devpad auth + ownership + actor identity) to the pipelines
 * orchestrator stub started by `./setup.ts`. Cookie (user-channel) calls
 * use raw `fetch` + `Cookie` header — same pattern as signoff.test.ts.
 */

const OTHER_USER_ID = "test-user-pipelines-other";
const OWNED_PACKAGE_ID = "pipeline-package_proxy_owned";
const OTHER_PACKAGE_ID = "pipeline-package_proxy_other";
const OWNED_GRANT_ID = "pipeline-grant_proxy_owned";
const OTHER_GRANT_ID = "pipeline-grant_proxy_other";
const DASHBOARD_PROJECT_ID = "project_pipelines_dashboard";

let owned_run_id = "";
let unowned_run_id = "";
let user_cookie = "";

const upstream_calls_for = (path_fragment: string) =>
	getPipelinesUpstreamCalls().filter((call) => call.path.includes(path_fragment));

describe("Pipelines proxy (issue #156)", () => {
	beforeAll(async () => {
		const { db, close } = open_test_db();

		await db
			.insert(user_table)
			.values({ id: OTHER_USER_ID, name: "Other Pipelines User", github_id: 910_000_002 })
			.onConflictDoNothing();

		await db.insert(pipeline_package).values({ id: OWNED_PACKAGE_ID, owner_id: TEST_USER_ID, name: "proxy-owned" });
		await db.insert(pipeline_package).values({ id: OTHER_PACKAGE_ID, owner_id: OTHER_USER_ID, name: "proxy-other" });

		await db.insert(project).values({
			id: DASHBOARD_PROJECT_ID,
			project_id: "pipelines-dashboard",
			name: "Dashboard Contract Test",
			owner_id: TEST_USER_ID,
		});

		const inserted_runs = await db
			.insert(pipeline_run)
			.values([
				{
					package_id: OWNED_PACKAGE_ID,
					version_set_id: "vs_proxy_owned",
					shape: "gradual",
					resolved_rollout: { type: "atomic" },
					resolved_gates: {},
				},
				{
					package_id: OTHER_PACKAGE_ID,
					version_set_id: "vs_proxy_other",
					shape: "gradual",
					resolved_rollout: { type: "atomic" },
					resolved_gates: {},
				},
			])
			.returning({ id: pipeline_run.id, package_id: pipeline_run.package_id });

		await db.insert(pipeline_grant).values([
			{ id: OWNED_GRANT_ID, package_id: OWNED_PACKAGE_ID, stage_name: "production", scope: "anthropic:messages" },
			{ id: OTHER_GRANT_ID, package_id: OTHER_PACKAGE_ID, stage_name: "production", scope: "anthropic:messages" },
		]);

		close();

		owned_run_id = inserted_runs.find((r) => r.package_id === OWNED_PACKAGE_ID)?.id ?? "";
		unowned_run_id = inserted_runs.find((r) => r.package_id === OTHER_PACKAGE_ID)?.id ?? "";
		if (owned_run_id === "" || unowned_run_id === "") throw new Error("run fixtures missing");

		user_cookie = await createUserSessionCookie();
	});

	afterAll(async () => {
		if (!has_test_db()) return;
		const { db, close } = open_test_db();
		await db.delete(pipeline_grant).where(inArray(pipeline_grant.package_id, [OWNED_PACKAGE_ID, OTHER_PACKAGE_ID]));
		await db.delete(pipeline_run).where(inArray(pipeline_run.package_id, [OWNED_PACKAGE_ID, OTHER_PACKAGE_ID]));
		await db.delete(pipeline_package).where(inArray(pipeline_package.id, [OWNED_PACKAGE_ID, OTHER_PACKAGE_ID]));
		await db.delete(project).where(eq(project.id, DASHBOARD_PROJECT_ID));
		await db.delete(user_table).where(eq(user_table.id, OTHER_USER_ID));
		close();
	});

	test("unauthenticated approve is rejected with 401 and never forwarded", async () => {
		resetPipelinesUpstreamCalls();
		const res = await fetch(`${TEST_BASE_URL}/runs/${owned_run_id}/approve`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ stage_name: "production", decision: "approved" }),
		});
		expect(res.status).toBe(401);
		expect(upstream_calls_for("/runs/").length).toBe(0);
	});

	test("api-key approve is human-only — 403 human_approval_required, not forwarded", async () => {
		resetPipelinesUpstreamCalls();
		const result = await t.client.pipelines.approve(owned_run_id, {
			stage_name: "production",
			decision: "approved",
		});
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.message).toBe("human_approval_required");
		expect(result.error.status_code).toBe(403);
		expect(upstream_calls_for("/approve").length).toBe(0);
	});

	test("cookie grant approve on a package the user doesn't own → 404, not forwarded", async () => {
		resetPipelinesUpstreamCalls();
		const res = await fetch(`${TEST_BASE_URL}/grants/${OTHER_GRANT_ID}/approve`, {
			method: "POST",
			headers: { "content-type": "application/json", cookie: user_cookie },
			body: JSON.stringify({ user_id: TEST_USER_ID }),
		});
		expect(res.status).toBe(404);
		const body: unknown = await res.json();
		expect(body).toMatchObject({ error: "Not found" });
		expect(upstream_calls_for("/grants/").length).toBe(0);
	});

	test("cookie approve on an owned package forwards actor headers and strips identity claims", async () => {
		resetPipelinesUpstreamCalls();
		const res = await fetch(`${TEST_BASE_URL}/runs/${owned_run_id}/approve`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				cookie: user_cookie,
				// Client-supplied actor identity must never reach the
				// orchestrator — the proxy builds its own header map.
				"X-Devpad-Actor": "attacker-supplied-id",
				"X-Devpad-Actor-Channel": "api",
			},
			body: JSON.stringify({
				stage_name: "production",
				decision: "approved",
				// A forged user_id in the body must be dropped by the proxy too —
				// the recorded approver always comes from auth, never the body.
				user_id: "attacker-supplied-id",
				reason: "looks good",
			}),
		});
		expect(res.status).toBe(200);

		const calls = upstream_calls_for("/approve");
		expect(calls.length).toBe(1);
		const call = calls.at(0);
		if (!call) throw new Error("no upstream call recorded");
		expect(call.authorization).toBe("Bearer test-pipelines-token");
		expect(call.actor).toBe(TEST_USER_ID);
		expect(call.actor_channel).toBe("user");

		const forwarded: unknown = JSON.parse(call.body);
		expect(forwarded).toMatchObject({ stage_name: "production", reason: "looks good" });
		expect(forwarded).not.toHaveProperty("user_id");
	});

	test("cookie approve on a run inside a package the user doesn't own → 404 (existence not leaked)", async () => {
		resetPipelinesUpstreamCalls();
		const res = await fetch(`${TEST_BASE_URL}/runs/${unowned_run_id}/approve`, {
			method: "POST",
			headers: { "content-type": "application/json", cookie: user_cookie },
			body: JSON.stringify({ stage_name: "production", decision: "approved" }),
		});
		expect(res.status).toBe(404);
		expect(upstream_calls_for("/approve").length).toBe(0);
	});

	test("api-key cancel on an owned package forwards with channel api", async () => {
		resetPipelinesUpstreamCalls();
		const result = await t.client.pipelines.cancel(owned_run_id);
		expect(result.ok).toBe(true);

		const calls = upstream_calls_for("/cancel");
		expect(calls.length).toBe(1);
		const call = calls.at(0);
		if (!call) throw new Error("no upstream call recorded");
		expect(call.authorization).toBe("Bearer test-pipelines-token");
		expect(call.actor).toBe(TEST_USER_ID);
		expect(call.actor_channel).toBe("api");
		// user_id stripped even on the body-less mutation path.
		expect(call.body).not.toContain("user_id");
	});

	test("api-key redispatch is human-only — 403 human_approval_required, not forwarded", async () => {
		resetPipelinesUpstreamCalls();
		const result = await t.client.pipelines.redispatch(owned_run_id);
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.message).toBe("human_approval_required");
		expect(result.error.status_code).toBe(403);
		expect(upstream_calls_for("/redispatch").length).toBe(0);
	});

	test("cookie redispatch on an owned run forwards with actor headers (user channel)", async () => {
		resetPipelinesUpstreamCalls();
		const res = await fetch(`${TEST_BASE_URL}/runs/${owned_run_id}/redispatch`, {
			method: "POST",
			headers: { "content-type": "application/json", cookie: user_cookie },
			body: JSON.stringify({}),
		});
		expect(res.status).toBe(200);

		const calls = upstream_calls_for("/redispatch");
		expect(calls.length).toBe(1);
		const call = calls.at(0);
		if (!call) throw new Error("no upstream call recorded");
		expect(call.authorization).toBe("Bearer test-pipelines-token");
		expect(call.actor).toBe(TEST_USER_ID);
		expect(call.actor_channel).toBe("user");
	});

	test("dispatches GET on an unowned run → 404, not forwarded", async () => {
		resetPipelinesUpstreamCalls();
		const res = await fetch(`${TEST_BASE_URL}/runs/${unowned_run_id}/dispatches`, {
			method: "GET",
			headers: { "content-type": "application/json", cookie: user_cookie },
		});
		expect(res.status).toBe(404);
		const body: unknown = await res.json();
		expect(body).toMatchObject({ error: "Not found" });
		expect(upstream_calls_for("/dispatches").length).toBe(0);
	});

	test("dispatches GET on an owned run forwards to the orchestrator", async () => {
		resetPipelinesUpstreamCalls();
		const res = await fetch(`${TEST_BASE_URL}/runs/${owned_run_id}/dispatches`, {
			method: "GET",
			headers: { "content-type": "application/json", cookie: user_cookie },
		});
		expect(res.status).toBe(200);

		const calls = upstream_calls_for("/dispatches");
		expect(calls.length).toBe(1);
		const call = calls.at(0);
		if (!call) throw new Error("no upstream call recorded");
		expect(call.actor).toBe(TEST_USER_ID);
		expect(call.actor_channel).toBe("user");
	});

	// ─── Wire-contract enforcement (verification-hardening 2.2) ──────
	//
	// The proxy parses every upstream body with the matching schema from
	// `@devpad/schema/pipelines`. A body violating the schema (here: the
	// historically-fatal string-encoded `resolved_gates`) must be a 502
	// `pipelines_contract_violation` — never a silently broken page.

	test("run GET with a string-encoded resolved_gates upstream → 502 pipelines_contract_violation", async () => {
		setPipelinesStubResponder(({ pathname }) => {
			if (pathname !== `/runs/${owned_run_id}`) return null;
			const bad = pipelines_stub_run();
			bad.resolved_gates = "{}";
			return pipelinesStubJson(bad);
		});
		try {
			const res = await fetch(`${TEST_BASE_URL}/runs/${owned_run_id}`, {
				method: "GET",
				headers: { "content-type": "application/json", cookie: user_cookie },
			});
			expect(res.status).toBe(502);
			const body: unknown = await res.json();
			expect(body).toMatchObject({ error: "pipelines_contract_violation" });
		} finally {
			setPipelinesStubResponder(null);
		}
	});

	test("schema-valid upstream run body passes through unchanged (200)", async () => {
		setPipelinesStubResponder(({ pathname }) =>
			pathname === `/runs/${owned_run_id}` ? pipelinesStubJson(pipelines_stub_run()) : null,
		);
		try {
			const res = await fetch(`${TEST_BASE_URL}/runs/${owned_run_id}`, {
				method: "GET",
				headers: { "content-type": "application/json", cookie: user_cookie },
			});
			expect(res.status).toBe(200);
			const body: unknown = await res.json();
			expect(body).toMatchObject({
				id: "pipeline-run_stub",
				package_id: "pipeline-package_stub",
				resolved_gates: {},
			});
		} finally {
			setPipelinesStubResponder(null);
		}
	});

	// ─── Remaining wire DTOs (2.3c): run start, deny, deletes, ────────
	// analysis templates, oidc trust, dashboard. Same rule: a malformed
	// upstream value is a 502 `pipelines_contract_violation`, never a
	// silently-broken page; a valid one is relayed unchanged.

	test("run start with a malformed upstream value → 502 pipelines_contract_violation", async () => {
		resetPipelinesUpstreamCalls();
		setPipelinesStubResponder(({ method, pathname }) =>
			method === "POST" && pathname === "/runs" ? pipelinesStubJson({ status: "queued" }) : null,
		);
		try {
			const res = await fetch(`${TEST_BASE_URL}/runs`, {
				method: "POST",
				headers: { "content-type": "application/json", cookie: user_cookie },
				body: JSON.stringify({ package_id: OWNED_PACKAGE_ID, version_set_id: "vs_proxy_owned" }),
			});
			expect(res.status).toBe(502);
			const body: unknown = await res.json();
			expect(body).toMatchObject({ error: "pipelines_contract_violation" });
		} finally {
			setPipelinesStubResponder(null);
		}
	});

	test("run start valid upstream relays the run-start value", async () => {
		resetPipelinesUpstreamCalls();
		const res = await fetch(`${TEST_BASE_URL}/runs`, {
			method: "POST",
			headers: { "content-type": "application/json", cookie: user_cookie },
			body: JSON.stringify({ package_id: OWNED_PACKAGE_ID, version_set_id: "vs_proxy_owned" }),
		});
		expect(res.status).toBe(200);
		const body: unknown = await res.json();
		expect(body).toMatchObject({ run_id: "pipeline-run_stub", status: "queued" });
	});

	test("grant deny with a malformed upstream value → 502 pipelines_contract_violation", async () => {
		setPipelinesStubResponder(({ pathname }) =>
			pathname === `/grants/${OWNED_GRANT_ID}/deny` ? pipelinesStubJson({ success: false }) : null,
		);
		try {
			const res = await fetch(`${TEST_BASE_URL}/grants/${OWNED_GRANT_ID}/deny`, {
				method: "POST",
				headers: { "content-type": "application/json", cookie: user_cookie },
				body: JSON.stringify({ reason: "not needed" }),
			});
			expect(res.status).toBe(502);
			const body: unknown = await res.json();
			expect(body).toMatchObject({ error: "pipelines_contract_violation" });
		} finally {
			setPipelinesStubResponder(null);
		}
	});

	test("grant deny valid upstream relays the deny ack", async () => {
		const res = await fetch(`${TEST_BASE_URL}/grants/${OWNED_GRANT_ID}/deny`, {
			method: "POST",
			headers: { "content-type": "application/json", cookie: user_cookie },
			body: JSON.stringify({ reason: "not needed" }),
		});
		expect(res.status).toBe(200);
		const body: unknown = await res.json();
		expect(body).toMatchObject({ success: true });
	});

	test("package delete with a malformed upstream value → 502 pipelines_contract_violation", async () => {
		setPipelinesStubResponder(({ method, pathname }) =>
			method === "DELETE" && pathname === `/packages/${OWNED_PACKAGE_ID}`
				? pipelinesStubJson({ deleted: false })
				: null,
		);
		try {
			const res = await fetch(`${TEST_BASE_URL}/packages/${OWNED_PACKAGE_ID}`, {
				method: "DELETE",
				headers: { "content-type": "application/json", cookie: user_cookie },
			});
			expect(res.status).toBe(502);
			const body: unknown = await res.json();
			expect(body).toMatchObject({ error: "pipelines_contract_violation" });
		} finally {
			setPipelinesStubResponder(null);
		}
	});

	test("package delete valid upstream relays the deleted ack", async () => {
		const res = await fetch(`${TEST_BASE_URL}/packages/${OWNED_PACKAGE_ID}`, {
			method: "DELETE",
			headers: { "content-type": "application/json", cookie: user_cookie },
		});
		expect(res.status).toBe(200);
		const body: unknown = await res.json();
		expect(body).toMatchObject({ deleted: true });
	});

	test("analysis-template routes: valid upstream passes through on every verb", async () => {
		const headers = { "content-type": "application/json", cookie: user_cookie };

		const list = await fetch(`${TEST_BASE_URL}/analysis-templates`, { headers });
		expect(list.status).toBe(200);
		const list_body: unknown = await list.json();
		expect(Array.isArray(list_body)).toBe(true);
		expect(list_body).toMatchObject([{ name: "stub", threshold_dsl: "errors > 0" }]);

		const single = await fetch(`${TEST_BASE_URL}/analysis-templates/pipeline-analysis-template_stub`, { headers });
		expect(single.status).toBe(200);

		const created = await fetch(`${TEST_BASE_URL}/analysis-templates`, {
			method: "POST",
			headers,
			body: JSON.stringify({ owner_id: TEST_USER_ID, name: "new", threshold_dsl: "errors > 0" }),
		});
		expect(created.status).toBe(200);

		const patched = await fetch(`${TEST_BASE_URL}/analysis-templates/pipeline-analysis-template_stub`, {
			method: "PATCH",
			headers,
			body: JSON.stringify({ name: "renamed" }),
		});
		expect(patched.status).toBe(200);

		const removed = await fetch(`${TEST_BASE_URL}/analysis-templates/pipeline-analysis-template_stub`, {
			method: "DELETE",
			headers,
		});
		expect(removed.status).toBe(200);
		const removed_body: unknown = await removed.json();
		expect(removed_body).toMatchObject({ deleted: true });
	});

	test("analysis-template list with a malformed row → 502 pipelines_contract_violation", async () => {
		setPipelinesStubResponder(({ pathname }) =>
			pathname === "/analysis-templates" ? pipelinesStubJson([{ id: "t1" }]) : null,
		);
		try {
			const res = await fetch(`${TEST_BASE_URL}/analysis-templates`, {
				headers: { "content-type": "application/json", cookie: user_cookie },
			});
			expect(res.status).toBe(502);
			const body: unknown = await res.json();
			expect(body).toMatchObject({ error: "pipelines_contract_violation" });
		} finally {
			setPipelinesStubResponder(null);
		}
	});

	test("analysis-template single GET with a malformed row → 502 pipelines_contract_violation", async () => {
		setPipelinesStubResponder(({ pathname }) =>
			pathname === "/analysis-templates/pipeline-analysis-template_stub" ? pipelinesStubJson({ name: "x" }) : null,
		);
		try {
			const res = await fetch(`${TEST_BASE_URL}/analysis-templates/pipeline-analysis-template_stub`, {
				headers: { "content-type": "application/json", cookie: user_cookie },
			});
			expect(res.status).toBe(502);
			const body: unknown = await res.json();
			expect(body).toMatchObject({ error: "pipelines_contract_violation" });
		} finally {
			setPipelinesStubResponder(null);
		}
	});

	test("oidc-trust routes: valid upstream passes through on every verb", async () => {
		const headers = { "content-type": "application/json", cookie: user_cookie };

		const list = await fetch(`${TEST_BASE_URL}/oidc-trust`, { headers });
		expect(list.status).toBe(200);
		const list_body: unknown = await list.json();
		expect(Array.isArray(list_body)).toBe(true);
		expect(list_body).toMatchObject([{ provider: "github", github_owner: "stub-owner" }]);

		const single = await fetch(`${TEST_BASE_URL}/oidc-trust/pipeline-oidc-trust_stub`, { headers });
		expect(single.status).toBe(200);

		const created = await fetch(`${TEST_BASE_URL}/oidc-trust`, {
			method: "POST",
			headers,
			body: JSON.stringify({
				owner_id: TEST_USER_ID,
				provider: "github",
				github_owner: "stub-owner",
				repo_pattern: "*",
				expected_audience: "https://pipelines.example",
			}),
		});
		expect(created.status).toBe(200);

		const patched = await fetch(`${TEST_BASE_URL}/oidc-trust/pipeline-oidc-trust_stub`, {
			method: "PATCH",
			headers,
			body: JSON.stringify({ repo_pattern: "fix/*" }),
		});
		expect(patched.status).toBe(200);

		const removed = await fetch(`${TEST_BASE_URL}/oidc-trust/pipeline-oidc-trust_stub`, { method: "DELETE", headers });
		expect(removed.status).toBe(200);
		const removed_body: unknown = await removed.json();
		expect(removed_body).toMatchObject({ deleted: true });
	});

	test("oidc-trust list with a malformed row → 502 pipelines_contract_violation", async () => {
		setPipelinesStubResponder(({ pathname }) =>
			pathname === "/oidc-trust" ? pipelinesStubJson([{ id: "trust1" }]) : null,
		);
		try {
			const res = await fetch(`${TEST_BASE_URL}/oidc-trust`, {
				headers: { "content-type": "application/json", cookie: user_cookie },
			});
			expect(res.status).toBe(502);
			const body: unknown = await res.json();
			expect(body).toMatchObject({ error: "pipelines_contract_violation" });
		} finally {
			setPipelinesStubResponder(null);
		}
	});

	test("oidc-trust single GET with a malformed row → 502 pipelines_contract_violation", async () => {
		setPipelinesStubResponder(({ pathname }) =>
			pathname === "/oidc-trust/pipeline-oidc-trust_stub" ? pipelinesStubJson({ provider: "gitlab" }) : null,
		);
		try {
			const res = await fetch(`${TEST_BASE_URL}/oidc-trust/pipeline-oidc-trust_stub`, {
				headers: { "content-type": "application/json", cookie: user_cookie },
			});
			expect(res.status).toBe(502);
			const body: unknown = await res.json();
			expect(body).toMatchObject({ error: "pipelines_contract_violation" });
		} finally {
			setPipelinesStubResponder(null);
		}
	});

	test("archive forwards on an owned package and 404s on someone else's", async () => {
		resetPipelinesUpstreamCalls();
		const owned = await t.client.pipelines.packages.archive(OWNED_PACKAGE_ID);
		expect(owned.ok).toBe(true);
		const other = await t.client.pipelines.packages.unarchive(OTHER_PACKAGE_ID);
		expect(other.ok).toBe(false);
		expect(upstream_calls_for("/archive").length).toBe(1);
		expect(upstream_calls_for("/unarchive").length).toBe(0);
	});

	test("unscoped run list omits an archived package; its run stays readable", async () => {
		const set_archived = async (archived_at: string | null) => {
			const { db, close } = open_test_db();
			await db.update(pipeline_package).set({ archived_at }).where(eq(pipeline_package.id, OWNED_PACKAGE_ID));
			close();
		};
		setPipelinesStubResponder(({ pathname }) =>
			pathname === "/runs" ? pipelinesStubJson([{ ...pipelines_stub_run(), package_id: OWNED_PACKAGE_ID }]) : null,
		);
		const headers = { cookie: user_cookie };
		try {
			await set_archived(new Date().toISOString());
			const list = await fetch(`${TEST_BASE_URL}/runs`, { headers });
			const listed: unknown = await list.json();
			expect(listed).toEqual([]);
			const detail = await fetch(`${TEST_BASE_URL}/runs/${owned_run_id}`, { headers });
			expect(detail.status).toBe(200);
		} finally {
			await set_archived(null);
			setPipelinesStubResponder(null);
		}
	});

	test("dashboard assembled body satisfies pipelines_dashboard_wire (pulse leniency intact)", async () => {
		const res = await fetch(`${TEST_BASE_URL}/pipelines/dashboard?project_id=${DASHBOARD_PROJECT_ID}`, {
			headers: { "content-type": "application/json", cookie: user_cookie },
		});
		expect(res.status).toBe(200);
		const body: unknown = await res.json();
		expect(pipelines_dashboard_wire.safeParse(body).success).toBe(true);
		expect(body).toMatchObject({ pulse: null, run_counts: { total: 0 } });
	});
});
