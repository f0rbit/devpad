/**
 * @module pipelines/__tests__/integration/check-session-route
 *
 * `POST /auth/check-session` (verification-hardening 3.3): the local
 * operator path that mints a `check:read`-only session. Auth matrix:
 * no bearer → 401, session bearer → 403 (sessions never mint
 * sessions), admin bearer → 200 with scope exactly `["check:read"]`,
 * invalid body → 400, sign/gate unset → 503. The response body is
 * parsed against the `oidc-exchange` success contract so the minted
 * session shape can't drift.
 */

import { describe, expect, test } from "bun:test";
import type { OidcAudit, OidcSessionClaims } from "@devpad/core/services/pipelines";
import { err, ok, type Result } from "@f0rbit/corpus";
import { oidc_exchange_success } from "@devpad/schema/contracts";
import type { Database } from "@devpad/schema/database/types";
import type { AuthError, AuthIdentity } from "../../src/auth";
import { is_bearer_valid, parse_bearer_header } from "../../src/auth";
import type { AuthGate, PulseEmitterLite, RoutesDeps } from "../../src/routes";
import { make_routes } from "../../src/routes";
import { create_test_db, seed_package, seed_user, TEST_ADMIN_TOKEN, TEST_OPERATORS } from "./helpers";

const FAKE_SESSION_TOKEN = "fake.check-session.session-token";

const oidc_audit: OidcAudit = {
	sub: "repo:f0rbit/devpad:ref:refs/heads/main",
	repository: "f0rbit/devpad",
	ref: "refs/heads/main",
	sha: "abc123",
	run_id: "123",
	actor: "ci-bot",
};

const auth_gate: AuthGate<AuthIdentity> = {
	check: async (request) => {
		const header = request.headers.get("authorization");
		const token = parse_bearer_header(header);
		if (token === null) {
			return { ok: false as const, error: { code: "unauthorized" as const, message: "no bearer" } satisfies AuthError };
		}
		if (is_bearer_valid(header, FAKE_SESSION_TOKEN)) {
			return {
				ok: true as const,
				value: {
					kind: "session" as const,
					scope: ["check:read"],
					package_ids: ["pipeline-package_devpad"],
					trust_policy_id: "tp-test",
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

const signed_claims: OidcSessionClaims[] = [];

const not_used_verify_oidc = async (): Promise<Result<never, { reason: string }>> =>
	err({ reason: "not used in these tests" });
const not_used_verify_session = async (): Promise<Result<never, { reason: string }>> =>
	err({ reason: "not used in these tests" });

const fake_sign_session = async (claims: OidcSessionClaims): Promise<Result<string, { reason: string }>> => {
	signed_claims.push(claims);
	const header = btoa(JSON.stringify({ alg: "HS256", typ: "JWT" }));
	const payload = btoa(JSON.stringify(claims));
	return ok(`${header}.${payload}.sig`);
};
const failing_sign_session = async (): Promise<Result<string, { reason: string }>> =>
	err({ reason: "OIDC_SESSION_SIGNING_KEY not bound on this Worker" });

type Setup = { app: ReturnType<typeof make_routes>; db: Database };

const build_setup = (opts: { omit_auth?: boolean; omit_oidc?: boolean; sign_fails?: boolean } = {}): Setup => {
	const db = create_test_db();
	const deps: RoutesDeps = {
		db,
		operators: TEST_OPERATORS,
		do_router: { get: () => ({ fetch: async () => new Response("", { status: 500 }) }) },
		manifests: { get: async () => null },
		templates: { resolve: async () => null },
		lineage: { previous: async () => null },
		auth: opts.omit_auth ? undefined : auth_gate,
		pulse: { emit: async () => undefined } satisfies PulseEmitterLite,
		oidc: opts.omit_oidc
			? undefined
			: {
					sign_session: opts.sign_fails ? failing_sign_session : fake_sign_session,
					verify_oidc: not_used_verify_oidc,
					verify_session: not_used_verify_session,
				},
	};
	return { app: make_routes(() => deps), db };
};

const post_check_session = async (setup: Setup, body: unknown, headers: Record<string, string> = {}) => {
	const res = await setup.app.fetch(
		new Request("http://run.local/auth/check-session", {
			method: "POST",
			headers: { "content-type": "application/json", ...headers },
			body: JSON.stringify(body),
		}),
	);
	const raw: unknown = await res.json();
	return {
		status: res.status,
		body: raw as { ok: boolean; value?: Record<string, unknown>; error?: Record<string, unknown> },
	};
};

const admin_headers = (): Record<string, string> => ({ authorization: `Bearer ${TEST_ADMIN_TOKEN}` });
const session_headers = (): Record<string, string> => ({ authorization: `Bearer ${FAKE_SESSION_TOKEN}` });

describe("POST /auth/check-session", () => {
	test("401 without a bearer", async () => {
		const setup = build_setup();
		const res = await post_check_session(setup, { package_id: "pipeline-package_devpad" });
		expect(res.status).toBe(401);
		expect(res.body.error?.code).toBe("unauthorized");
	});

	test("403 for a session bearer — sessions cannot mint sessions", async () => {
		const setup = build_setup();
		const res = await post_check_session(setup, { package_id: "pipeline-package_devpad" }, session_headers());
		expect(res.status).toBe(403);
		expect(res.body.error?.code).toBe("forbidden");
	});

	test("401 for an invalid bearer", async () => {
		const setup = build_setup();
		const res = await post_check_session(
			setup,
			{ package_id: "pipeline-package_devpad" },
			{
				authorization: "Bearer wrong-token",
			},
		);
		expect(res.status).toBe(401);
	});

	test("200 with admin bearer: scope exactly [check:read], contract-valid body", async () => {
		const setup = build_setup();
		await seed_user(setup.db);
		await seed_package(setup.db, "user_test", { id: "pipeline-package_devpad", name: "devpad" });

		const res = await post_check_session(setup, { package_id: "pipeline-package_devpad" }, admin_headers());
		expect(res.status).toBe(200);
		expect(res.body.ok).toBe(true);
		const value = res.body.value as {
			session_token: string;
			expires_at: string;
			scope: string[];
			package_ids: string[];
			trust_policy_id: string;
		};
		// Token shape only — never log the actual value
		expect(value.session_token.split(".")).toHaveLength(3);
		expect(value.scope).toEqual(["check:read"]);
		expect(value.package_ids).toEqual(["pipeline-package_devpad"]);

		const parsed = oidc_exchange_success.safeParse(res.body.value);
		expect(parsed.success).toBe(true);

		// TTL: ≤15 minutes, ~15 minutes
		const expires = new Date(value.expires_at).getTime();
		const now = Date.now();
		expect(expires).toBeGreaterThan(now + 8 * 60 * 1000);
		expect(expires).toBeLessThanOrEqual(now + 15 * 60 * 1000 + 2000);
	});

	test("signed claims carry the check session shape", async () => {
		signed_claims.length = 0;
		const setup = build_setup();
		await post_check_session(setup, { package_id: "pipeline-package_devpad" }, admin_headers());
		expect(signed_claims).toHaveLength(1);
		const claims = signed_claims[0];
		expect(claims.scope).toEqual(["check:read"]);
		expect(claims.sub).toBe("package:pipeline-package_devpad");
		expect(claims.package_ids).toEqual(["pipeline-package_devpad"]);
		expect(claims.oidc.sub).toBe("operator:check-session");
	});

	test("400 when package_id is missing", async () => {
		const setup = build_setup();
		const res = await post_check_session(setup, {}, admin_headers());
		expect(res.status).toBe(400);
		expect(res.body.error?.code).toBe("invalid_request");
	});

	test("400 when body is not JSON", async () => {
		const setup = build_setup();
		const res = await setup.app.fetch(
			new Request("http://run.local/auth/check-session", {
				method: "POST",
				headers: { "content-type": "application/json", ...admin_headers() },
				body: "not-json{{{",
			}),
		);
		expect(res.status).toBe(400);
	});

	test("503 when the auth gate is unset", async () => {
		const setup = build_setup({ omit_auth: true });
		const res = await post_check_session(setup, { package_id: "pipeline-package_devpad" }, admin_headers());
		expect(res.status).toBe(503);
		expect(res.body.error?.code).toBe("auth_unavailable");
	});

	test("503 when the OIDC signing bundle is unset", async () => {
		const setup = build_setup({ omit_oidc: true });
		const res = await post_check_session(setup, { package_id: "pipeline-package_devpad" }, admin_headers());
		expect(res.status).toBe(503);
		expect(res.body.error?.code).toBe("auth_unavailable");
	});

	test("503 when the signing key is missing", async () => {
		const setup = build_setup({ sign_fails: true });
		const res = await post_check_session(setup, { package_id: "pipeline-package_devpad" }, admin_headers());
		expect(res.status).toBe(503);
		expect(res.body.error?.code).toBe("auth_unavailable");
	});
});
