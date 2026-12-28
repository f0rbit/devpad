/**
 * @module pipelines/__tests__/integration/ops-exceptions-route
 *
 * `GET /ops/exceptions?script=&since=` (verification-hardening 3.5):
 *
 *   - auth matrix: no bearer → 401, session without `check:read` →
 *     403, session with `check:read` → 200, admin bearer → 200
 *   - `script` is the contract allowlist enum; `since` is ISO with
 *     offset, ≤24h ago (exactly 24h ok, +1ms rejected, non-ISO
 *     rejected) and never in the future
 *   - vault error mapping mirrors VaultDispatcher at HTTP level
 *     (grant_denied 403, upstream/grant_check 502, invalid_input 400,
 *     contract violation 502) and an unbound binding is 503
 *   - the vault identity is derived from the verified identity — the
 *     `?package_id=` query param has no effect — and a session bound
 *     to no package fails closed
 */

import { describe, expect, test } from "bun:test";
import type { OidcAudit } from "@devpad/core/services/pipelines";
import {
	cloudflare_observability_output,
	observability_since_window_ms,
	type CloudflareObservabilityOutput,
} from "@devpad/schema/contracts";
import type { AuthError, AuthIdentity } from "../../src/auth";
import { is_bearer_valid, parse_bearer_header } from "../../src/auth";
import type { CloudflareVaultBinding } from "../../src/bindings";
import type { AuthGate, PulseEmitterLite, RoutesDeps } from "../../src/routes";
import { make_routes } from "../../src/routes";
import { create_test_db, default_manifest, get_json, TEST_ADMIN_TOKEN, type Envelope, TEST_OPERATORS } from "./helpers";
import { make_fake_cloudflare_vault, type FakeVaultOutcome } from "./fake-cloudflare-vault";

const NOW = new Date("2026-12-05T12:00:00.000Z");

const SINCE_RECENT = new Date(NOW.getTime() - 60_000).toISOString();
const SINCE_EXACT_24H = new Date(NOW.getTime() - observability_since_window_ms).toISOString();
const SINCE_24H_PLUS_1MS = new Date(NOW.getTime() - observability_since_window_ms - 1).toISOString();
const SINCE_FUTURE = new Date(NOW.getTime() + 60 * 60_000).toISOString();

const SESSION_NO_SCOPE_TOKEN = "test.session.no-scope";
const SESSION_CHECK_READ_TOKEN = "test.session.check-read";
const SESSION_EMPTY_PACKAGES_TOKEN = "test.session.empty-packages";
const SESSION_PACKAGE_ID = "pipeline-package_devpad";

const oidc_audit: OidcAudit = {
	sub: "repo:f0rbit/devpad:ref:refs/tags/v2.6.11",
	repository: "f0rbit/devpad",
	ref: "refs/tags/v2.6.11",
	sha: "abc1234",
	run_id: "12345",
	actor: "ci-bot",
};

const session_identity = (scope: string[], package_ids: string[]): AuthIdentity => ({
	kind: "session",
	scope,
	package_ids,
	trust_policy_id: "tp-test",
	oidc: oidc_audit,
});

const auth_gate: AuthGate<AuthIdentity> = {
	check: async (request) => {
		const header = request.headers.get("authorization");
		const token = parse_bearer_header(header);
		if (token === null) {
			return {
				ok: false as const,
				error: { code: "unauthorized" as const, message: "no bearer" } satisfies AuthError,
			};
		}
		if (is_bearer_valid(header, SESSION_NO_SCOPE_TOKEN))
			return { ok: true as const, value: session_identity(["runs:events"], [SESSION_PACKAGE_ID]) };
		if (is_bearer_valid(header, SESSION_CHECK_READ_TOKEN))
			return { ok: true as const, value: session_identity(["check:read"], [SESSION_PACKAGE_ID]) };
		if (is_bearer_valid(header, SESSION_EMPTY_PACKAGES_TOKEN))
			return { ok: true as const, value: session_identity(["check:read"], []) };
		if (is_bearer_valid(header, TEST_ADMIN_TOKEN))
			return { ok: true as const, value: { kind: "admin" as const, reason: "pipelines_token" as const } };
		return { ok: false as const, error: { code: "unauthorized" as const, message: "bad token" } satisfies AuthError };
	},
};

type SetupOptions = {
	outcome?: FakeVaultOutcome;
	/** `null` = leave the CLOUDFLARE binding unbound (503 path). */
	vault?: CloudflareVaultBinding | null;
};

const build_setup = (
	options: SetupOptions = {},
): { app: ReturnType<typeof make_routes>; headers: (token: string) => Record<string, string> } => {
	const fake =
		options.vault === null
			? null
			: (options.vault ??
				make_fake_cloudflare_vault(
					options.outcome ?? {
						ok: true,
						value: { script: "devpad-unified", since: SINCE_RECENT, exception_count: 0, samples: [] },
					},
					{ now: NOW },
				).binding);
	const deps: RoutesDeps = {
		db: create_test_db(),
		operators: TEST_OPERATORS,
		do_router: { get: () => ({ fetch: async () => new Response("", { status: 500 }) }) },
		manifests: { get: async () => default_manifest },
		templates: { resolve: async () => null },
		lineage: { previous: async () => null },
		auth: auth_gate,
		pulse: { emit: async () => undefined } satisfies PulseEmitterLite,
		ops: { vault: fake ?? undefined, now: () => NOW },
	};
	return {
		app: make_routes(() => deps),
		headers: (token: string) => ({ authorization: `Bearer ${token}` }),
	};
};

const get_ops = async (
	app: ReturnType<typeof make_routes>,
	query: string,
	headers: Record<string, string>,
): Promise<{ status: number; body: Envelope<CloudflareObservabilityOutput> }> =>
	await get_json<CloudflareObservabilityOutput>(app, `/ops/exceptions?${query}`, headers);

const expect_value = (body: Envelope<CloudflareObservabilityOutput>): CloudflareObservabilityOutput => {
	if (body.value === undefined) throw new Error(`expected ok envelope with value, got: ${JSON.stringify(body)}`);
	return cloudflare_observability_output.parse(body.value);
};

describe("GET /ops/exceptions — auth matrix", () => {
	test("no bearer → 401", async () => {
		const { app, headers } = build_setup();
		const { status, body } = await get_ops(app, `script=devpad-unified&since=${SINCE_RECENT}`, headers("nope"));
		expect(status).toBe(401);
		expect(body.error?.code).toBe("unauthorized");
	});

	test("session without check:read → 403 insufficient_scope", async () => {
		const { app, headers } = build_setup();
		const { status, body } = await get_ops(
			app,
			`script=devpad-unified&since=${SINCE_RECENT}`,
			headers(SESSION_NO_SCOPE_TOKEN),
		);
		expect(status).toBe(403);
		expect(body.error?.code).toBe("insufficient_scope");
	});

	test("session with check:read → 200 with the contract-shaped value", async () => {
		const { app, headers } = build_setup();
		const { status, body } = await get_ops(
			app,
			`script=devpad-unified&since=${SINCE_RECENT}`,
			headers(SESSION_CHECK_READ_TOKEN),
		);
		expect(status).toBe(200);
		const value = expect_value(body);
		expect(value.script).toBe("devpad-unified");
		expect(value.exception_count).toBe(0);
	});

	test("admin bearer → 200", async () => {
		const { app, headers } = build_setup();
		const { status, body } = await get_ops(
			app,
			`script=devpad-unified&since=${SINCE_RECENT}`,
			headers(TEST_ADMIN_TOKEN),
		);
		expect(status).toBe(200);
		expect(body.ok).toBe(true);
	});
});

describe("GET /ops/exceptions — query validation", () => {
	test("script outside the allowlist enum → 400", async () => {
		const { app, headers } = build_setup();
		const { status, body } = await get_ops(app, `script=vault&since=${SINCE_RECENT}`, headers(TEST_ADMIN_TOKEN));
		expect(status).toBe(400);
		expect(body.error?.code).toBe("invalid_query");
	});

	test("missing script → 400", async () => {
		const { app, headers } = build_setup();
		const { status, body } = await get_ops(app, `since=${SINCE_RECENT}`, headers(TEST_ADMIN_TOKEN));
		expect(status).toBe(400);
		expect(body.error?.code).toBe("invalid_query");
	});

	test("exactly 24h ago → 200", async () => {
		const { app, headers } = build_setup();
		const { status } = await get_ops(app, `script=devpad-unified&since=${SINCE_EXACT_24H}`, headers(TEST_ADMIN_TOKEN));
		expect(status).toBe(200);
	});

	test("24h ago +1ms → 400 naming since", async () => {
		const { app, headers } = build_setup();
		const { status, body } = await get_ops(
			app,
			`script=devpad-unified&since=${SINCE_24H_PLUS_1MS}`,
			headers(TEST_ADMIN_TOKEN),
		);
		expect(status).toBe(400);
		expect(JSON.stringify(body)).toContain("since");
	});

	test("future since → 400", async () => {
		const { app, headers } = build_setup();
		const { status, body } = await get_ops(
			app,
			`script=devpad-unified&since=${SINCE_FUTURE}`,
			headers(TEST_ADMIN_TOKEN),
		);
		expect(status).toBe(400);
		expect(body.error?.code).toBe("invalid_query");
	});

	test("since without ISO-offset shape → 400", async () => {
		const { app, headers } = build_setup();
		const { status, body } = await get_ops(app, "script=devpad-unified&since=yesterday", headers(TEST_ADMIN_TOKEN));
		expect(status).toBe(400);
		expect(body.error?.code).toBe("invalid_query");
	});

	test("since with a +00:00 offset is accepted (contract fixture shape)", async () => {
		const { app, headers } = build_setup();
		const since_offset = SINCE_RECENT.replace("Z", "+00:00");
		const { status } = await get_ops(
			app,
			`script=devpad-unified&since=${encodeURIComponent(since_offset)}`,
			headers(TEST_ADMIN_TOKEN),
		);
		expect(status).toBe(200);
	});
});

describe("GET /ops/exceptions — vault identity derivation", () => {
	test("session identity uses package_ids[0] with production environment", async () => {
		const fake = make_fake_cloudflare_vault(
			{ ok: true, value: { script: "devpad-unified", since: SINCE_RECENT, exception_count: 0, samples: [] } },
			{ now: NOW },
		);
		const { app, headers } = build_setup({ vault: fake.binding });
		const { status } = await get_ops(
			app,
			`script=devpad-unified&since=${SINCE_RECENT}`,
			headers(SESSION_CHECK_READ_TOKEN),
		);
		expect(status).toBe(200);
		expect(fake.calls).toHaveLength(1);
		expect(fake.calls[0].identity).toEqual({ package_id: SESSION_PACKAGE_ID, environment: "production" });
	});

	test("admin identity falls back to the devpad package", async () => {
		const fake = make_fake_cloudflare_vault(
			{ ok: true, value: { script: "devpad-unified", since: SINCE_RECENT, exception_count: 0, samples: [] } },
			{ now: NOW },
		);
		const { app, headers } = build_setup({ vault: fake.binding });
		const { status } = await get_ops(app, `script=devpad-unified&since=${SINCE_RECENT}`, headers(TEST_ADMIN_TOKEN));
		expect(status).toBe(200);
		expect(fake.calls[0].identity).toEqual({ package_id: "devpad", environment: "production" });
	});

	test("a ?package_id= query param has NO effect on the derived identity", async () => {
		const fake = make_fake_cloudflare_vault(
			{ ok: true, value: { script: "devpad-unified", since: SINCE_RECENT, exception_count: 0, samples: [] } },
			{ now: NOW },
		);
		const { app, headers } = build_setup({ vault: fake.binding });
		const { status } = await get_ops(
			app,
			`script=devpad-unified&since=${SINCE_RECENT}&package_id=other-package`,
			headers(SESSION_CHECK_READ_TOKEN),
		);
		expect(status).toBe(200);
		expect(fake.calls[0].identity.package_id).toBe(SESSION_PACKAGE_ID);
	});

	test("session bound to no package → 403 (fails closed, never borrows devpad)", async () => {
		const fake = make_fake_cloudflare_vault(
			{ ok: true, value: { script: "devpad-unified", since: SINCE_RECENT, exception_count: 0, samples: [] } },
			{ now: NOW },
		);
		const { app, headers } = build_setup({ vault: fake.binding });
		const { status, body } = await get_ops(
			app,
			`script=devpad-unified&since=${SINCE_RECENT}`,
			headers(SESSION_EMPTY_PACKAGES_TOKEN),
		);
		expect(status).toBe(403);
		expect(body.error?.code).toBe("package_scope_mismatch");
		expect(fake.calls).toHaveLength(0);
	});
});

describe("GET /ops/exceptions — vault error mapping", () => {
	const query = `script=devpad-unified&since=${SINCE_RECENT}`;

	test("unbound CLOUDFLARE binding → 503 vault_unbound", async () => {
		const { app, headers } = build_setup({ vault: null });
		const { status, body } = await get_ops(app, query, headers(TEST_ADMIN_TOKEN));
		expect(status).toBe(503);
		expect(body.error?.code).toBe("vault_unbound");
	});

	test("grant_denied → 403 grant_denied", async () => {
		const { app, headers } = build_setup({
			outcome: { ok: false, error: { kind: "grant_denied", scope: "cloudflare:observability:read" } },
		});
		const { status, body } = await get_ops(app, query, headers(TEST_ADMIN_TOKEN));
		expect(status).toBe(403);
		expect(body.error?.code).toBe("grant_denied");
	});

	test("upstream_error → 502 vault_upstream_error", async () => {
		const { app, headers } = build_setup({
			outcome: {
				ok: false,
				error: { kind: "upstream_error", cause: { kind: "network", message: "dns failure" } },
			},
		});
		const { status, body } = await get_ops(app, query, headers(TEST_ADMIN_TOKEN));
		expect(status).toBe(502);
		expect(body.error?.code).toBe("vault_upstream_error");
	});

	test("grant_check_failed → 502 vault_grant_check_failed", async () => {
		const { app, headers } = build_setup({
			outcome: { ok: false, error: { kind: "grant_check_failed", message: "grants registry unreachable" } },
		});
		const { status, body } = await get_ops(app, query, headers(TEST_ADMIN_TOKEN));
		expect(status).toBe(502);
		expect(body.error?.code).toBe("vault_grant_check_failed");
	});

	test("invalid_input → 400 vault_invalid_input", async () => {
		const { app, headers } = build_setup({
			outcome: { ok: false, error: { kind: "invalid_input", message: "script not in allowlist" } },
		});
		const { status, body } = await get_ops(app, query, headers(TEST_ADMIN_TOKEN));
		expect(status).toBe(400);
		expect(body.error?.code).toBe("vault_invalid_input");
	});

	test("a thrown RPC call → 502 vault_upstream_error", async () => {
		const { binding } = make_fake_cloudflare_vault(
			{ ok: true, value: { script: "devpad-unified", since: SINCE_RECENT, exception_count: 0, samples: [] } },
			{ now: NOW, throws: "rpc exploded" },
		);
		const { app, headers } = build_setup({ vault: binding });
		const { status, body } = await get_ops(app, query, headers(TEST_ADMIN_TOKEN));
		expect(status).toBe(502);
		expect(body.error?.code).toBe("vault_upstream_error");
	});

	test("contract-violating vault response → 502 vault_contract_violation", async () => {
		const { binding } = make_fake_cloudflare_vault(
			{ ok: true, value: { script: "devpad-unified", since: SINCE_RECENT, exception_count: 1.5, samples: [] } },
			{ now: NOW, validate_output: false },
		);
		const { app, headers } = build_setup({ vault: binding });
		const { status, body } = await get_ops(app, query, headers(TEST_ADMIN_TOKEN));
		expect(status).toBe(502);
		expect(body.error?.code).toBe("vault_contract_violation");
	});

	test("an ok vault result with samples surfaces them", async () => {
		const samples = [{ ts: NOW.toISOString(), message: "Error: boom" }];
		const { app, headers } = build_setup({
			outcome: { ok: true, value: { script: "devpad-unified", since: SINCE_RECENT, exception_count: 3, samples } },
		});
		const { status, body } = await get_ops(app, query, headers(TEST_ADMIN_TOKEN));
		expect(status).toBe(200);
		const value = expect_value(body);
		expect(value.exception_count).toBe(3);
		expect(value.samples).toHaveLength(1);
		expect(value.samples[0].message).toBe("Error: boom");
	});
});
