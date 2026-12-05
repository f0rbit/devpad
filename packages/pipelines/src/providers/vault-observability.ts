/**
 * @module pipelines/providers/vault-observability
 *
 * Vault-backed Cloudflare Observability query for `GET /ops/exceptions`
 * (verification-hardening 3.5). Backed by vault's `CloudflareVault`
 * service binding — vault holds the Observability credential (Secrets
 * Store) and enforces the `cloudflare:observability:read` grant for
 * `(identity.package_id, identity.environment)` before touching its
 * token. Identity travels as an explicit RPC argument (CF service
 * bindings do NOT propagate caller env vars — cross-repo invariant).
 *
 * The canonical wire contract lives in
 * `packages/schema/src/contracts/cloudflare-observability.ts`; every
 * vault response is Zod-validated against it, so a contract-violating
 * response is a typed error, never a silently-wrong exception count.
 *
 * Error mapping mirrors `vault-dispatcher.ts` (same `GitHubVaultError`
 * family, lifted to HTTP codes by `ops-exceptions-route.ts`):
 *
 *   grant_denied       → 403 grant_denied
 *   upstream_error     → 502 vault_upstream_error
 *   grant_check_failed → 502 vault_grant_check_failed
 *   invalid_input      → 400 vault_invalid_input
 *   identity_missing   → 500 vault_identity_missing (cannot happen on
 *                        this route — identity is derived server-side)
 */

import { err, ok, type Result, try_catch_async } from "@f0rbit/corpus";
import {
	cloudflare_observability_result,
	observability_grant_scope,
	type CloudflareObservabilityIdentity,
	type CloudflareObservabilityOutput,
	type CloudflareObservabilityQueryInput,
	type CloudflareVaultWireError,
} from "@devpad/schema/contracts";
import type { CloudflareVaultBinding } from "../bindings";

export type VaultObservabilityError =
	| { code: "grant_denied"; message: string }
	| { code: "vault_grant_check_failed"; message: string }
	| { code: "vault_identity_missing"; message: string }
	| { code: "vault_invalid_input"; message: string }
	| { code: "vault_upstream_error"; message: string }
	| { code: "vault_contract_violation"; message: string };

export type VaultObservability = {
	query(
		input: CloudflareObservabilityQueryInput,
		identity: CloudflareObservabilityIdentity,
	): Promise<Result<CloudflareObservabilityOutput, VaultObservabilityError>>;
};

const map_vault_error = (error: CloudflareVaultWireError): VaultObservabilityError => {
	switch (error.kind) {
		case "grant_denied":
			return {
				code: "grant_denied",
				message: `vault denied scope ${error.scope}${error.reason ? `: ${error.reason}` : ""} — grant ${observability_grant_scope} for this package`,
			};
		case "grant_check_failed":
			return { code: "vault_grant_check_failed", message: `vault grant check failed: ${error.message}` };
		case "identity_missing":
			return { code: "vault_identity_missing", message: `vault rejected caller identity: ${error.message}` };
		case "invalid_input":
			return { code: "vault_invalid_input", message: error.message };
		case "upstream_error":
			return {
				code: "vault_upstream_error",
				message: `vault could not query Cloudflare (${error.cause.kind}): ${error.cause.message}`,
			};
	}
};

export const make_vault_observability = (vault: CloudflareVaultBinding): VaultObservability => ({
	query: async (input, identity) => {
		const call = await try_catch_async(
			() => vault.observability_query(input, identity),
			(cause) => (cause instanceof Error ? cause.message : String(cause)),
		);
		if (!call.ok) {
			return err({ code: "vault_upstream_error", message: `vault observability_query call failed: ${call.error}` });
		}

		const parsed = cloudflare_observability_result.safeParse(call.value);
		if (!parsed.success) {
			return err({
				code: "vault_contract_violation",
				message: `vault response violates the cloudflare-observability contract (${String(parsed.error.issues.length)} issues, first at ${parsed.error.issues[0]?.path.join(".") ?? "unknown"})`,
			});
		}
		if (!parsed.data.ok) return err(map_vault_error(parsed.data.error));
		return ok(parsed.data.value);
	},
});
