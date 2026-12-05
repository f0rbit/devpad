/**
 * Tests for the check-identity acquisition (phase 3, task 3.7).
 *
 * The fetch is injected; every response body here mirrors the real wire
 * shapes (`oidc_exchange_response` / the check-session envelope). Tokens
 * never appear in error messages — that's asserted too.
 */
import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { CHECK_SESSION_SCOPE } from "@devpad/schema/contracts";
import { acquire_check_identity, type IdentityEnv } from "./check-identity";
import type { FetchFn } from "./smoke";

const ORCH = "https://orchestrator.example";

const session_value = {
	session_token: "sess_abc",
	expires_at: "2026-12-05T00:15:00.000Z",
	scope: [CHECK_SESSION_SCOPE],
	package_ids: ["devpad"],
	trust_policy_id: "policy-1",
};

const json_body = (init?: RequestInit): unknown => {
	const raw = init?.body;
	if (typeof raw !== "string") throw new Error("expected a string request body in the recorded call");
	return JSON.parse(raw);
};

const recorded_fetch = (routes: ((url: string, init?: RequestInit) => Response | undefined)[]) => {
	const calls: { url: string; init?: RequestInit }[] = [];
	const do_fetch: FetchFn = (input, init) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		calls.push({ url, init });
		for (const route of routes) {
			const response = route(url, init);
			if (response !== undefined) return Promise.resolve(response);
		}
		return Promise.reject(new Error(`no route matched ${url}`));
	};
	return { do_fetch, calls };
};

const rejecting_fetch: FetchFn = () => Promise.reject(new Error("ECONNREFUSED"));

const json_response = (status: number, body: unknown): Response =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const oidc_env: IdentityEnv = {
	ci_token_url: "https://token.actions.githubusercontent.com/oidc",
	ci_token: "actions-request-token",
};

describe("acquire_check_identity", () => {
	test("CI path: requests the OIDC token with the orchestrator audience and exchanges it", async () => {
		const { do_fetch, calls } = recorded_fetch([
			(url) =>
				url.startsWith("https://token.actions.githubusercontent.com/oidc")
					? json_response(200, { value: "github-oidc-jwt" })
					: undefined,
			(url, init) =>
				url === `${ORCH}/auth/github-oidc` && init?.method === "POST"
					? json_response(200, { ok: true, value: session_value })
					: undefined,
		]);
		const result = await acquire_check_identity({
			orchestrator_base: ORCH,
			package_id: "devpad",
			env: oidc_env,
			fetch: do_fetch,
		});
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value).toStrictEqual({
			session_token: "sess_abc",
			source: "oidc",
			expires_at: session_value.expires_at,
			scope: [CHECK_SESSION_SCOPE],
		});
		expect(calls[0]?.url).toContain(`audience=${encodeURIComponent(ORCH)}`);
		expect(calls[0]?.init?.headers).toMatchObject({ Authorization: "Bearer actions-request-token" });
		const exchange_body = z
			.object({ jwt: z.string(), package_id: z.string(), requested_scope: z.array(z.string()) })
			.parse(json_body(calls[1]?.init));
		expect(exchange_body).toStrictEqual({
			jwt: "github-oidc-jwt",
			package_id: "devpad",
			requested_scope: [CHECK_SESSION_SCOPE],
		});
	});

	test("CI path: a denied exchange is a failure naming the code, not a skip", async () => {
		const { do_fetch } = recorded_fetch([
			(url) =>
				url.startsWith("https://token.actions.githubusercontent.com/oidc")
					? json_response(200, { value: "github-oidc-jwt" })
					: undefined,
			(url) =>
				url === `${ORCH}/auth/github-oidc`
					? json_response(200, {
							ok: false,
							error: { code: "trust_policy_mismatch", message: "ref not allowed by the trust policy" },
						})
					: undefined,
		]);
		const result = await acquire_check_identity({ orchestrator_base: ORCH, env: oidc_env, fetch: do_fetch });
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe("exchange_failed");
		expect(result.error.message).toContain("trust_policy_mismatch");
	});

	test("operator path: exchanges PIPELINES_TOKEN for a check session", async () => {
		const { do_fetch, calls } = recorded_fetch([
			(url, init) =>
				url === `${ORCH}/auth/check-session` && init?.method === "POST"
					? json_response(200, { ok: true, value: session_value })
					: undefined,
		]);
		const result = await acquire_check_identity({
			orchestrator_base: ORCH,
			env: { pipelines_token: "admin-bearer" },
			fetch: do_fetch,
		});
		expect(result.ok).toBe(true);
		if (result.ok) expect(result.value.source).toBe("operator");
		expect(calls[0]?.init?.headers).toMatchObject({ Authorization: "Bearer admin-bearer" });
		const body = z.object({ package_id: z.string() }).parse(json_body(calls[0]?.init));
		expect(body).toStrictEqual({ package_id: "devpad" });
	});

	test("no credentials anywhere → hard failure, never a skip", async () => {
		const result = await acquire_check_identity({ orchestrator_base: ORCH, env: {}, fetch: fetch });
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error.kind).toBe("no_identity");
			expect(result.error.message).toContain("no identity available");
		}
	});

	test("a session minted without check:read is rejected", async () => {
		const { do_fetch } = recorded_fetch([
			() =>
				json_response(200, {
					ok: true,
					value: { ...session_value, scope: ["packages:write"] },
				}),
		]);
		const result = await acquire_check_identity({
			orchestrator_base: ORCH,
			env: { pipelines_token: "admin-bearer" },
			fetch: do_fetch,
		});
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.message).toContain(CHECK_SESSION_SCOPE);
	});

	test("unreachable orchestrator → request_failed with no token material", async () => {
		const result = await acquire_check_identity({
			orchestrator_base: ORCH,
			env: { pipelines_token: "sess_abc" },
			fetch: rejecting_fetch,
		});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error.kind).toBe("request_failed");
			expect(result.error.message).not.toContain("sess_abc");
		}
	});
});
