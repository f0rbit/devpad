/**
 * @module pipelines/__tests__/integration/fake-cloudflare-vault
 *
 * In-memory `CloudflareVaultBinding` fake (verification-hardening 2.4
 * pattern, mirroring the vault-dispatcher test fake): validates every
 * request AND response against the `cloudflare-observability` contract
 * so a malformed call from production code fails here, not silently
 * downstream. Knobs:
 *
 *   - `now` — the clock the input's 24h `since` window is validated
 *     against (fixture replay must use `observability_fixture_now`)
 *   - `validate_output: false` — simulates a misbehaving vault by
 *     returning the outcome verbatim, so the provider's
 *     contract-violation mapping can be tested (a type-valid but
 *     contract-invalid payload, e.g. a fractional `exception_count`)
 *   - `throws` — simulates a rejected RPC call
 */

import { err, ok } from "@f0rbit/corpus";
import {
	cloudflare_observability_identity,
	cloudflare_observability_query_input_at,
	cloudflare_observability_result,
	observability_fixture_now,
	type CloudflareObservabilityIdentity,
	type CloudflareObservabilityOutput,
	type CloudflareVaultWireError,
} from "@devpad/schema/contracts";
import type { CloudflareVaultBinding } from "../../src/bindings";

export type RecordedObservabilityCall = {
	input: { script: string; since: string };
	identity: CloudflareObservabilityIdentity;
};

export type FakeVaultOutcome =
	| { ok: true; value: CloudflareObservabilityOutput }
	| { ok: false; error: CloudflareVaultWireError };

export type FakeVaultOptions = {
	/** Clock the input's 24h `since` window is validated against. */
	now?: Date;
	/** Parse the response through the contract (default true). */
	validate_output?: boolean;
	/** Throw instead of returning — simulates a rejected RPC. */
	throws?: string;
};

export const make_fake_cloudflare_vault = (
	outcome: FakeVaultOutcome,
	opts: FakeVaultOptions = {},
): { binding: CloudflareVaultBinding; calls: RecordedObservabilityCall[] } => {
	const calls: RecordedObservabilityCall[] = [];
	const binding: CloudflareVaultBinding = {
		observability_query: async (input, identity) => {
			// The fake validates its own traffic against the
			// cloudflare-observability contract — a malformed call from
			// production code fails here, not silently downstream.
			cloudflare_observability_query_input_at(opts.now ?? observability_fixture_now).parse(input);
			cloudflare_observability_identity.parse(identity);
			calls.push({ input, identity });

			if (opts.throws !== undefined) throw new Error(opts.throws);

			const raw = outcome.ok ? ok(outcome.value) : err(outcome.error);
			if (opts.validate_output === false) return raw;
			return cloudflare_observability_result.parse(raw);
		},
	};
	return { binding, calls };
};
