/**
 * @module pipelines/__tests__/integration/vault-observability
 *
 * Coverage for `make_vault_observability` (verification-hardening 3.5):
 * the vault-backed Cloudflare Observability provider behind
 * `GET /ops/exceptions`.
 *
 *   - forwards input + identity verbatim to the binding
 *   - validates its traffic against the `cloudflare-observability`
 *     contract (the fake parses every call; the contract's valid
 *     fixtures are replayed through the provider)
 *   - maps vault error kinds to provider error codes (mirror of
 *     `vault-dispatcher`, lifted to HTTP codes by the route)
 *   - a contract-violating vault response is a typed
 *     `vault_contract_violation`, never a silently-wrong count
 *
 * Invalid-fixture payloads that can't be expressed in valid TS (an
 * out-of-contract error kind) are asserted at the schema level below;
 * the provider's contract-violation mapping is proven with payloads
 * that ARE type-valid but Zod-invalid (fractional count, 6 samples).
 */

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "bun:test";
import {
	cloudflare_observability_output,
	cloudflare_observability_query_input_at,
	cloudflare_observability_result,
	cloudflare_vault_error,
	observability_fixture_now,
	type CloudflareVaultWireError,
} from "@devpad/schema/contracts";
import { make_vault_observability, type VaultObservabilityError } from "../../src/providers/vault-observability";
import { make_fake_cloudflare_vault } from "./fake-cloudflare-vault";

const CONTRACT_DIR = join(
	dirname(fileURLToPath(import.meta.url)),
	"..",
	"..",
	"..",
	"..",
	"contracts",
	"cloudflare-observability",
);

const read_fixtures = (side: "valid" | "invalid", prefix: string): Array<{ file: string; raw: unknown }> =>
	readdirSync(join(CONTRACT_DIR, side))
		.filter((name) => name.startsWith(`${prefix}.`) && name.endsWith(".json"))
		.toSorted()
		.map((file) => {
			const raw: unknown = JSON.parse(readFileSync(join(CONTRACT_DIR, side, file), "utf8"));
			return { file, raw };
		});

const IDENTITY = { package_id: "devpad", environment: "production" as const };
const INPUT = { script: "devpad-unified" as const, since: "2026-11-28T11:30:00.000Z" };

const failing = async (error: CloudflareVaultWireError): Promise<VaultObservabilityError> => {
	const { binding } = make_fake_cloudflare_vault({ ok: false, error });
	const result = await make_vault_observability(binding).query(INPUT, IDENTITY);
	if (result.ok) throw new Error(`expected failure, got ok: ${JSON.stringify(result.value)}`);
	return result.error;
};

describe("make_vault_observability", () => {
	test("forwards input + identity verbatim", async () => {
		const { binding, calls } = make_fake_cloudflare_vault({
			ok: true,
			value: { script: "devpad-unified", since: INPUT.since, exception_count: 0, samples: [] },
		});
		const result = await make_vault_observability(binding).query(INPUT, IDENTITY);

		expect(result.ok).toBe(true);
		expect(calls).toHaveLength(1);
		expect(calls[0].input).toEqual(INPUT);
		expect(calls[0].identity).toEqual(IDENTITY);
	});

	test("success carries the contract-shaped output", async () => {
		const { binding } = make_fake_cloudflare_vault({
			ok: true,
			value: {
				script: "devpad-pipelines",
				since: "2026-11-28T08:15:30Z",
				exception_count: 42,
				samples: [{ ts: "2026-11-28T09:01:12.345Z", message: "TypeError: boom" }],
			},
		});
		const result = await make_vault_observability(binding).query(INPUT, IDENTITY);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(cloudflare_observability_output.parse(result.value).exception_count).toBe(42);
	});

	test("grant_denied → grant_denied naming the scope", async () => {
		const e = await failing({ kind: "grant_denied", scope: "cloudflare:observability:read" });
		expect(e.code).toBe("grant_denied");
		expect(e.message).toContain("cloudflare:observability:read");
	});

	test("grant_check_failed → vault_grant_check_failed with vault message", async () => {
		const e = await failing({ kind: "grant_check_failed", message: "grants registry unreachable" });
		expect(e.code).toBe("vault_grant_check_failed");
		expect(e.message).toContain("grants registry unreachable");
	});

	test("invalid_input → vault_invalid_input", async () => {
		const e = await failing({ kind: "invalid_input", message: "script not in allowlist" });
		expect(e.code).toBe("vault_invalid_input");
		expect(e.message).toBe("script not in allowlist");
	});

	test("identity_missing → vault_identity_missing", async () => {
		const e = await failing({ kind: "identity_missing", message: "no caller identity" });
		expect(e.code).toBe("vault_identity_missing");
	});

	test("upstream_error wraps the cause kind + message", async () => {
		const rate_limited = await failing({
			kind: "upstream_error",
			cause: { kind: "rate_limited", status: 429, message: "too many requests" },
		});
		expect(rate_limited.code).toBe("vault_upstream_error");
		expect(rate_limited.message).toContain("rate_limited");
		expect(rate_limited.message).toContain("too many requests");

		const network = await failing({ kind: "upstream_error", cause: { kind: "network", message: "dns" } });
		expect(network.code).toBe("vault_upstream_error");
		expect(network.message).toContain("dns");
	});

	test("a thrown RPC call maps to vault_upstream_error", async () => {
		const { binding } = make_fake_cloudflare_vault(
			{ ok: true, value: { script: "devpad-unified", since: INPUT.since, exception_count: 0, samples: [] } },
			{ throws: "the RPC target itself failed" },
		);
		const result = await make_vault_observability(binding).query(INPUT, IDENTITY);
		if (result.ok) throw new Error("expected failure, got ok");
		expect(result.error.code).toBe("vault_upstream_error");
		expect(result.error.message).toContain("the RPC target itself failed");
	});

	test("a type-valid but contract-invalid response → vault_contract_violation", async () => {
		// `exception_count: 1.5` is valid TS (number) but violates the
		// contract's int() — expressible without a cast, unlike a
		// structurally-broken payload.
		const { binding } = make_fake_cloudflare_vault(
			{ ok: true, value: { script: "devpad-unified", since: INPUT.since, exception_count: 1.5, samples: [] } },
			{ validate_output: false },
		);
		const result = await make_vault_observability(binding).query(INPUT, IDENTITY);
		if (result.ok) throw new Error("expected failure, got ok");
		expect(result.error.code).toBe("vault_contract_violation");
		expect(result.error.message).toContain("cloudflare-observability");
	});

	test("more samples than the contract allows → vault_contract_violation", async () => {
		// Six samples is valid TS (CloudflareObservabilityOutput puts no
		// ceiling on the array) but violates the schema's max(5) — the
		// same payload class as `invalid/output.too-many-samples.json`.
		const samples = Array.from({ length: 6 }, (_, i) => ({
			ts: `2026-11-28T11:4${String(i)}:00.000Z`,
			message: `Error ${String(i)}`,
		}));
		const { binding } = make_fake_cloudflare_vault(
			{ ok: true, value: { script: "devpad-unified", since: INPUT.since, exception_count: 6, samples } },
			{ validate_output: false },
		);
		const result = await make_vault_observability(binding).query(INPUT, IDENTITY);
		if (result.ok) throw new Error("expected failure, got ok");
		expect(result.error.code).toBe("vault_contract_violation");
	});
});

describe("cloudflare-observability fixture schemas", () => {
	test("every valid input fixture parses at the fixture clock", () => {
		for (const { file, raw } of read_fixtures("valid", "input")) {
			const result = cloudflare_observability_query_input_at(observability_fixture_now).safeParse(raw);
			expect(result.success, `valid/input/${file} should parse`).toBe(true);
		}
	});

	test("every invalid input fixture fails", () => {
		for (const { file, raw } of read_fixtures("invalid", "input")) {
			const result = cloudflare_observability_query_input_at(observability_fixture_now).safeParse(raw);
			expect(result.success, `invalid/input/${file} should fail`).toBe(false);
		}
	});

	test("every valid output fixture parses", () => {
		for (const { file, raw } of read_fixtures("valid", "output")) {
			const result = cloudflare_observability_output.safeParse(raw);
			expect(result.success, `valid/output/${file} should parse`).toBe(true);
		}
	});

	test("every invalid output fixture fails", () => {
		for (const { file, raw } of read_fixtures("invalid", "output")) {
			const result = cloudflare_observability_output.safeParse(raw);
			expect(result.success, `invalid/output/${file} should fail`).toBe(false);
		}
	});

	test("every valid error fixture parses", () => {
		for (const { file, raw } of read_fixtures("valid", "error")) {
			const result = cloudflare_vault_error.safeParse(raw);
			expect(result.success, `valid/error/${file} should parse`).toBe(true);
		}
	});
});

describe("valid result fixtures replayed through the provider", () => {
	const result_fixtures = (): Array<{ file: string; raw: unknown }> => read_fixtures("valid", "result");

	test("result.ok.json → provider ok with the contract count", async () => {
		const fixture = result_fixtures().find((f) => f.file.startsWith("result.ok"));
		expect(fixture).toBeDefined();
		if (fixture === undefined) return;
		const outcome = cloudflare_observability_result.parse(fixture.raw);
		const { binding } = make_fake_cloudflare_vault(outcome);
		const result = await make_vault_observability(binding).query(INPUT, IDENTITY);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.exception_count).toBe(3);
		expect(result.value.samples).toHaveLength(1);
	});

	test("result.grant-denied.json → grant_denied", async () => {
		const fixture = result_fixtures().find((f) => f.file.startsWith("result.grant-denied"));
		expect(fixture).toBeDefined();
		if (fixture === undefined) return;
		const outcome = cloudflare_observability_result.parse(fixture.raw);
		if (outcome.ok) throw new Error("grant-denied fixture should be a failure result");
		const e = await failing(outcome.error);
		expect(e.code).toBe("grant_denied");
		expect(e.message).toContain("no grant for (devpad, production)");
	});

	test("result.upstream-rate-limited.json → vault_upstream_error", async () => {
		const fixture = result_fixtures().find((f) => f.file.startsWith("result.upstream-rate-limited"));
		expect(fixture).toBeDefined();
		if (fixture === undefined) return;
		const outcome = cloudflare_observability_result.parse(fixture.raw);
		if (outcome.ok) throw new Error("upstream-rate-limited fixture should be a failure result");
		const e = await failing(outcome.error);
		expect(e.code).toBe("vault_upstream_error");
		expect(e.message).toContain("too many requests");
	});
});
