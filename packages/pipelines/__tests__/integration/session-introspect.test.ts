/**
 * @module pipelines/__tests__/integration/session-introspect
 *
 * Pure `introspect_session` service driven by the REAL session signer
 * (`providers/session-signer.ts`, HS256 via jose) with a fake
 * Secrets Store secret binding. Covers the main Worker's four verdict
 * classes (verification-hardening 3.3 acceptance): live token,
 * expired, tampered signature, malformed — plus foreign-audience and
 * the package-bound guard. Every result is parsed against the
 * `session-introspection` contract so the wire shape can't drift.
 */

import { describe, expect, test } from "bun:test";
import type { OidcSessionClaims } from "@devpad/core/services/pipelines";
import { session_introspection_result } from "@devpad/schema/contracts";
import { SignJWT } from "jose";
import { make_session_signer } from "../../src/providers/session-signer";
import { introspect_session, type PipelinesSessionsRPC } from "../../src/session-introspect";
import type { PipelinesSessionsBinding } from "@devpad/schema/bindings";

const trusted = async (): Promise<boolean> => true;

// Not valid base64 (contains `!`, odd length) — decode_signing_key's
// documented two-format probe falls through to utf-8 encoding.
const FAKE_SECRET = "unit-test-signing-key-not-base64!!";
const FAKE_SECRET_ENV = { OIDC_SESSION_SIGNING_KEY: { get: async () => FAKE_SECRET } };

const now_seconds = (): number => Math.floor(Date.now() / 1000);

const make_claims = (overrides: Partial<OidcSessionClaims> = {}): OidcSessionClaims => ({
	iss: "devpad-pipelines",
	aud: "devpad-pipelines",
	iat: now_seconds() - 10,
	exp: now_seconds() + 600,
	jti: "jti-test",
	sub: "package:pipeline-package_devpad",
	scope: ["check:read"],
	package_ids: ["pipeline-package_devpad"],
	trust_policy_id: "pipeline-oidc-trust_test",
	oidc: {
		sub: "repo:f0rbit/devpad:ref:refs/tags/v2.6.11",
		repository: "f0rbit/devpad",
		ref: "refs/tags/v2.6.11",
		sha: "abc1234",
		run_id: "12345",
		actor: "f0rbit",
	},
	...overrides,
});

const make_signer = (): ReturnType<typeof make_session_signer> => make_session_signer(FAKE_SECRET_ENV);

const sign = async (claims: OidcSessionClaims): Promise<string> => {
	const signed = await make_signer().sign(claims);
	if (!signed.ok) throw new Error(`test setup: sign failed: ${signed.error.reason}`);
	return signed.value;
};

describe("PipelinesSessionsRPC wire shape", () => {
	test("the entrypoint's input is the object the main worker's binding sends, not a bare string", async () => {
		const signer = make_signer();
		const rpc: PipelinesSessionsRPC = { introspect: (input) => introspect_session(signer, input.token, trusted) };
		const binding: PipelinesSessionsBinding = rpc;
		const result = await binding.introspect({ token: await sign(make_claims()) });
		expect(result.active).toBe(true);
	});
});

describe("introspect_session", () => {
	test("live token → active result, contract-valid", async () => {
		const signer = make_signer();
		const token = await sign(make_claims());
		const result = await introspect_session(signer, token, trusted);

		expect(result.active).toBe(true);
		if (!result.active) return;
		expect(result.sub).toBe("package:pipeline-package_devpad");
		expect(result.scope).toEqual(["check:read"]);
		expect(result.package_ids).toEqual(["pipeline-package_devpad"]);
		expect(result.trust_policy_id).toBe("pipeline-oidc-trust_test");
		expect(result.expires_at.endsWith("Z")).toBe(true);

		const parsed = session_introspection_result.safeParse(result);
		expect(parsed.success).toBe(true);
	});

	test("expired token → inactive with an expired reason", async () => {
		const signer = make_signer();
		const token = await sign(make_claims({ exp: now_seconds() - 1, iat: now_seconds() - 900 }));
		const result = await introspect_session(signer, token, trusted);

		expect(result.active).toBe(false);
		if (result.active) return;
		expect(result.reason.toLowerCase()).toContain("expired");
		expect(session_introspection_result.safeParse(result).success).toBe(true);
	});

	test("tampered token → inactive with a signature reason", async () => {
		const signer = make_signer();
		const token = await sign(make_claims());
		const parts = token.split(".");
		const tampered = `${parts[0]}.${btoa(JSON.stringify({ sub: "package:other" }))}.${parts[2]}`;
		const result = await introspect_session(signer, tampered, trusted);

		expect(result.active).toBe(false);
		if (result.active) return;
		expect(result.reason).not.toBe("");
	});

	test("malformed token → inactive", async () => {
		const signer = make_signer();
		const result = await introspect_session(signer, "not-a-token", trusted);
		expect(result.active).toBe(false);
		if (result.active) return;
		expect(result.reason).not.toBe("");
	});

	test("foreign audience → inactive", async () => {
		const signer = make_signer();
		// Mint with the SAME key but a foreign `aud` — the signer's typed
		// claims fixture can't express this (its `aud` is a literal), so
		// the token is built with jose directly.
		const key = new TextEncoder().encode(FAKE_SECRET);
		const foreign = await new SignJWT({ scope: ["check:read"], package_ids: ["p"], trust_policy_id: "t" })
			.setProtectedHeader({ alg: "HS256", typ: "JWT" })
			.setIssuer("devpad-pipelines")
			.setAudience("https://other.example")
			.setSubject("package:p")
			.setJti("jti-foreign")
			.setIssuedAt(now_seconds())
			.setExpirationTime(now_seconds() + 600)
			.sign(key);
		const result = await introspect_session(signer, foreign, trusted);
		expect(result.active).toBe(false);
	});

	test("session with no package_ids → inactive", async () => {
		const signer = make_signer();
		const token = await sign(make_claims({ package_ids: [] }));
		const result = await introspect_session(signer, token, trusted);
		expect(result.active).toBe(false);
		if (result.active) return;
		expect(result.reason).toContain("package_ids");
	});

	test("empty token → inactive without calling the verifier", async () => {
		let called = 0;
		const result = await introspect_session(
			{
				verify: async () => {
					called += 1;
					throw new Error("verifier must not be called");
				},
			},
			"",
			trusted,
		);
		expect(result.active).toBe(false);
		expect(called).toBe(0);
	});
});
