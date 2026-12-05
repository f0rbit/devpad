/**
 * @module pipelines/ops-exceptions-route
 *
 * `GET /ops/exceptions?script=&since=` (verification-hardening 3.5) —
 * the `check` verb's "any Workers exceptions since this deploy?"
 * probe against the orchestrator's own Workers.
 *
 * Auth: the admin bearer OR a session carrying `check:read` (same
 * fail-closed gate contract as the mutating routes — no gate wired ⇒
 * 503). The vault identity is DERIVED from the verified identity,
 * never from the request:
 *
 *   admin   → { package_id: "devpad", environment: "production" }
 *   session → { package_id: package_ids[0], environment: "production" }
 *
 * A session bound to no package fails closed (403) instead of
 * borrowing the "devpad" identity — the grant registry is keyed by
 * package, and a zero-package session must never read under one.
 *
 * `script` is the contract's fixed allowlist enum (only the
 * orchestrator's own Workers are queryable, even with a valid grant)
 * and `since` is an ISO timestamp with offset, no more than 24h in
 * the past and never in the future. Both come from
 * `cloudflare_observability_query_input_at(now)` with an injected
 * clock so tests pin the window boundary exactly.
 */

import { createLogger } from "@devpad/core/utils/logger";
import {
	cloudflare_observability_query_input_at,
	CHECK_SESSION_SCOPE,
	type CloudflareObservabilityIdentity,
	type CloudflareObservabilityOutput,
} from "@devpad/schema/contracts";
import type { AuthError, AuthIdentity } from "./auth";
import { make_vault_observability, type VaultObservabilityError } from "./providers/vault-observability";
import type { RoutesDeps } from "./routes";

const log = createLogger("pipelines:ops-exceptions");

/**
 * `script` + `since`, anchored to the route's injected clock. The
 * contract schema supplies the allowlist enum, the ISO-offset shape
 * and the 24h window; the extra refine rejects a future `since` (the
 * contract alone would accept one — "now − since ≤ 24h" is trivially
 * true for a future timestamp).
 */
const ops_exceptions_query_at = (now: Date) =>
	cloudflare_observability_query_input_at(now).refine(({ since }) => new Date(since).getTime() <= now.getTime(), {
		message: "since must not be in the future",
		path: ["since"],
	});

const STATUS_BY_CODE: Record<string, number> = {
	grant_denied: 403,
	vault_grant_check_failed: 502,
	vault_identity_missing: 500,
	vault_invalid_input: 400,
	vault_upstream_error: 502,
	vault_contract_violation: 502,
};

const json_envelope = (status: number, body: unknown): Response =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});

const envelope_err = (status: number, error: { code: string } & Record<string, unknown>): Response =>
	json_envelope(status, { ok: false, error });

const envelope_ok = (value: unknown): Response => json_envelope(200, { ok: true, value });

const auth_response = async (request: Request, deps: RoutesDeps): Promise<AuthIdentity | Response> => {
	if (deps.auth === undefined) {
		return envelope_err(503, { code: "auth_unavailable", message: "auth gate not configured on this Worker" });
	}
	const check = await deps.auth.check(request);
	if (!check.ok) {
		const error: AuthError = check.error;
		return envelope_err(error.code === "auth_unavailable" ? 503 : 401, error);
	}
	return check.value;
};

const scope_response = (identity: AuthIdentity): Response | null => {
	if (identity.kind === "admin") return null;
	if (!identity.scope.includes(CHECK_SESSION_SCOPE)) {
		return envelope_err(403, {
			code: "insufficient_scope",
			required: CHECK_SESSION_SCOPE,
			granted: identity.scope,
		});
	}
	return null;
};

/**
 * Derive the vault identity from the verified caller — never from the
 * query string. A session bound to no package yields the fail-closed
 * 403 response instead of borrowing the "devpad" identity.
 */
const vault_identity_for = (identity: AuthIdentity): CloudflareObservabilityIdentity | Response => {
	if (identity.kind === "admin") return { package_id: "devpad", environment: "production" };
	if (identity.package_ids.length === 0) {
		return envelope_err(403, {
			code: "package_scope_mismatch",
			message: "session is bound to no package — cannot derive a vault identity",
			allowed_package_ids: identity.package_ids,
		});
	}
	return { package_id: identity.package_ids[0], environment: "production" };
};

export const apply_ops_exceptions = async (request: Request, deps: RoutesDeps): Promise<Response> => {
	const identity = await auth_response(request, deps);
	if (identity instanceof Response) return identity;

	const deny = scope_response(identity);
	if (deny !== null) return deny;

	const vault_identity = vault_identity_for(identity);
	if (vault_identity instanceof Response) return vault_identity;

	const now = deps.ops?.now?.() ?? new Date();
	const url = new URL(request.url);
	const parsed = ops_exceptions_query_at(now).safeParse({
		script: url.searchParams.get("script") ?? "",
		since: url.searchParams.get("since") ?? "",
	});
	if (!parsed.success) return envelope_err(400, { code: "invalid_query", issues: parsed.error.issues });

	const vault = deps.ops?.vault;
	if (vault === undefined) {
		return envelope_err(503, {
			code: "vault_unbound",
			message: "CLOUDFLARE vault binding not configured on this Worker",
		});
	}

	const result = await make_vault_observability(vault).query(parsed.data, vault_identity);
	if (!result.ok) {
		const error: VaultObservabilityError = result.error;
		log.warn("ops exceptions query failed", { code: error.code, message: error.message });
		return envelope_err(STATUS_BY_CODE[error.code] ?? 500, error);
	}

	const value = {
		script: parsed.data.script,
		since: parsed.data.since,
		exception_count: result.value.exception_count,
		samples: result.value.samples,
	} satisfies CloudflareObservabilityOutput;
	return envelope_ok(value);
};
