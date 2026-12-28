/**
 * @module core/services/pipelines/__tests__/integration/oidc-glob
 *
 * Glob semantics for trust-policy matching (verification-hardening 3.3):
 * `compile_glob`'s `*` must not cross `/` (except the lone-`*` pattern,
 * which means "any value"), so `allowed_refs` entries can express
 * release-tag prefixes (`refs/tags/v*` → `refs/tags/v2.6.11`) while
 * exact entries (`refs/heads/main`) still match exactly.
 *
 * Also proves the `check:read` scope end-to-end: an exchange against a
 * policy granting exactly `["check:read"]` mints a session with exactly
 * that scope, and a ref outside the policy's globs is refused.
 */

import { describe, expect, test } from "bun:test";
import type { OidcSessionClaims, VerifiedOidcClaims } from "@devpad/core/services/pipelines";
import { compile_glob, exchange_oidc_for_session, match_trust_policy } from "@devpad/core/services/pipelines";
import { pipeline_oidc_trust } from "@devpad/schema/database/schema";
import { err, ok, type Result } from "@f0rbit/corpus";
import { create_test_db, seed_package, seed_user, TEST_OPERATORS } from "./helpers.js";

// ─── compile_glob unit cases ────────────────────────────────────────

describe("compile_glob", () => {
	test("lone `*` matches anything, including slashes", () => {
		expect(compile_glob("*").test("refs/heads/main")).toBe(true);
		expect(compile_glob("*").test("refs/tags/v2.6.11/beta")).toBe(true);
		expect(compile_glob("*").test("anything")).toBe(true);
	});

	test("`refs/tags/v*` matches tag prefixes but not nested segments or other refs", () => {
		const pattern = compile_glob("refs/tags/v*");
		expect(pattern.test("refs/tags/v2.6.11")).toBe(true);
		expect(pattern.test("refs/tags/v1")).toBe(true);
		expect(pattern.test("refs/tags/v2/beta")).toBe(false);
		expect(pattern.test("refs/heads/main")).toBe(false);
	});

	test("`refs/heads/main` stays an exact match", () => {
		const pattern = compile_glob("refs/heads/main");
		expect(pattern.test("refs/heads/main")).toBe(true);
		expect(pattern.test("refs/heads/main2")).toBe(false);
		expect(pattern.test("refs/heads/feature")).toBe(false);
		expect(pattern.test("refs/heads/main/extra")).toBe(false);
	});

	test("`*` matches within a segment only", () => {
		const pattern = compile_glob("forbit-*");
		expect(pattern.test("forbit-x")).toBe(true);
		expect(pattern.test("forbit-x-foo")).toBe(true);
		expect(pattern.test("forbit-x/sub")).toBe(false);
	});

	test("`?` matches exactly one non-`/` character", () => {
		expect(compile_glob("refs/tags/v?").test("refs/tags/v1")).toBe(true);
		expect(compile_glob("refs/tags/v?").test("refs/tags/v12")).toBe(false);
		expect(compile_glob("refs/tags/v?").test("refs/tags/v/1")).toBe(false);
	});

	test("regex metacharacters are escaped", () => {
		const pattern = compile_glob("refs/tags/v1.0");
		expect(pattern.test("refs/tags/v1.0")).toBe(true);
		expect(pattern.test("refs/tags/v1x0")).toBe(false);
	});

	test("patterns are anchored", () => {
		expect(compile_glob("v*").test("refs/tags/v1")).toBe(false);
		expect(compile_glob("*main").test("refs/heads/main")).toBe(false);
	});
});

// ─── Trust matching over allowed_refs globs ─────────────────────────

const BASE_AUDIENCE = "https://devpad-pipelines.dev-818.workers.dev";

type PolicyOverrides = Partial<{
	id: string;
	owner_id: string;
	github_owner: string;
	repo_pattern: string;
	allowed_refs: string[];
	allowed_actions: string[];
	expected_audience: string;
}>;

const make_policy = (overrides: PolicyOverrides = {}) => {
	const now = new Date().toISOString();
	return {
		id: overrides.id ?? "pipeline-oidc-trust_test",
		owner_id: "user_test",
		provider: "github" as const,
		github_owner: overrides.github_owner ?? "f0rbit",
		repo_pattern: overrides.repo_pattern ?? "*",
		allowed_refs: overrides.allowed_refs ?? ([] as string[]),
		allowed_environments: [] as string[],
		expected_audience: overrides.expected_audience ?? BASE_AUDIENCE,
		allowed_actions: overrides.allowed_actions ?? (["artifacts:upload", "runs:start"] as string[]),
		session_ttl_seconds: 900,
		last_used_at: null,
		repository_id: null,
		repository_owner_id: null,
		created_at: now,
		updated_at: now,
		created_by: "api",
		modified_by: "api",
		protected: false,
		deleted: false,
	};
};

const make_tag_claims = (ref: string, overrides: Partial<VerifiedOidcClaims> = {}): VerifiedOidcClaims => ({
	iss: "https://token.actions.githubusercontent.com",
	aud: BASE_AUDIENCE,
	exp: Math.floor(Date.now() / 1000) + 60,
	iat: Math.floor(Date.now() / 1000),
	sub: `repo:f0rbit/devpad:ref:${ref}`,
	repository: "f0rbit/devpad",
	repository_owner: "f0rbit",
	ref,
	sha: "abc1234",
	run_id: "12345",
	actor: "f0rbit",
	...overrides,
});

describe("match_trust_policy — allowed_refs globs", () => {
	const policy = make_policy({
		allowed_refs: ["refs/heads/main", "refs/tags/v*"],
		allowed_actions: ["check:read"],
	});

	test("`refs/tags/v2.6.11` matches the `refs/tags/v*` glob", () => {
		const matched = match_trust_policy(make_tag_claims("refs/tags/v2.6.11"), [policy]);
		expect(matched.ok).toBe(true);
		if (!matched.ok) return;
		expect(matched.value.granted_scope).toEqual(["check:read"]);
		expect(matched.value.policy.id).toBe(policy.id);
	});

	test("`refs/heads/main` matches the exact entry", () => {
		const matched = match_trust_policy(make_tag_claims("refs/heads/main"), [policy]);
		expect(matched.ok).toBe(true);
		if (!matched.ok) return;
		expect(matched.value.granted_scope).toEqual(["check:read"]);
	});

	test("`refs/heads/feature` and nested tag segments are refused", () => {
		const feature = match_trust_policy(make_tag_claims("refs/heads/feature"), [policy]);
		expect(feature.ok).toBe(false);
		if (feature.ok) return;
		expect(feature.error.kind).toBe("no_matching_policy");

		const nested = match_trust_policy(make_tag_claims("refs/tags/v2/beta"), [policy]);
		expect(nested.ok).toBe(false);
		if (nested.ok) return;
		expect(nested.error.kind).toBe("no_matching_policy");
	});

	test("empty allowed_refs still means wildcard (any ref)", () => {
		const wildcard = make_policy({ allowed_refs: [] });
		const matched = match_trust_policy(make_tag_claims("refs/tags/v2.6.11"), [wildcard]);
		expect(matched.ok).toBe(true);
	});
});

// ─── Exchange with a `check:read` policy ────────────────────────────

const make_fake_verifier = (claims_by_jwt: Map<string, VerifiedOidcClaims>) => ({
	verify: async (jwt: string): Promise<Result<VerifiedOidcClaims, { reason: string }>> => {
		const claims = claims_by_jwt.get(jwt);
		if (claims === undefined) return err({ reason: "unknown jwt" });
		return ok(claims);
	},
});

const make_fake_signer = (): {
	sign: (c: OidcSessionClaims) => Promise<Result<string, { reason: string }>>;
	signed: OidcSessionClaims[];
} => {
	const signed: OidcSessionClaims[] = [];
	return {
		signed,
		sign: async (claims: OidcSessionClaims): Promise<Result<string, { reason: string }>> => {
			signed.push(claims);
			const header = btoa(JSON.stringify({ alg: "HS256", typ: "JWT" }));
			const payload = btoa(JSON.stringify(claims));
			return ok(`${header}.${payload}.sig`);
		},
	};
};

describe("exchange_oidc_for_session — check:read policy", () => {
	test("mints exactly `check:read` for a release-tag ref", async () => {
		const db = create_test_db();
		const u = await seed_user(db);
		await seed_package(db, u.id, {
			id: "pipeline-package_devpad",
			name: "devpad",
			repo_url: "https://github.com/f0rbit/devpad",
		});
		await db.insert(pipeline_oidc_trust).values(
			make_policy({
				owner_id: u.id,
				allowed_refs: ["refs/heads/main", "refs/tags/v*"],
				allowed_actions: ["check:read"],
			}),
		);

		const claims = make_tag_claims("refs/tags/v2.6.11");
		const signer = make_fake_signer();
		const result = await exchange_oidc_for_session(
			{
				db,
				operators: TEST_OPERATORS,
				verify_oidc: make_fake_verifier(new Map([["jwt_a", claims]])).verify,
				sign_session: signer.sign,
				now: () => new Date(),
				new_jti: () => "jti_1",
			},
			{ jwt: "jwt_a", package_id: "pipeline-package_devpad" },
		);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.scope).toEqual(["check:read"]);
		expect(result.value.package_ids).toEqual(["pipeline-package_devpad"]);
		expect(signer.signed[0].oidc.ref).toBe("refs/tags/v2.6.11");
	});

	test("a ref outside the policy's globs yields trust_policy_failed", async () => {
		const db = create_test_db();
		const u = await seed_user(db);
		await db.insert(pipeline_oidc_trust).values(
			make_policy({
				owner_id: u.id,
				allowed_refs: ["refs/heads/main", "refs/tags/v*"],
				allowed_actions: ["check:read"],
			}),
		);

		const claims = make_tag_claims("refs/heads/feature");
		const result = await exchange_oidc_for_session(
			{
				db,
				operators: TEST_OPERATORS,
				verify_oidc: make_fake_verifier(new Map([["jwt_a", claims]])).verify,
				sign_session: make_fake_signer().sign,
				now: () => new Date(),
				new_jti: () => "jti_2",
			},
			{ jwt: "jwt_a" },
		);

		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe("trust_policy_failed");
	});
});
