/**
 * @module pipelines/session-introspect
 *
 * Pure introspection service for the zero-secret `check` identity
 * (verification-hardening 3.3, decision D3). The main Worker resolves
 * an `Authorization: Session <token>` request by asking THIS
 * orchestrator (over the `PIPELINES_SESSIONS` service binding) whether
 * the session token is live, instead of holding
 * `OIDC_SESSION_SIGNING_KEY` itself.
 *
 * The wire shape is devpad's own cross-repo contract
 * (`@devpad/schema/contracts/session-introspection`): a discriminated
 * union of `{ active: true, sub, scope, package_ids, trust_policy_id,
 * expires_at }` and `{ active: false, reason }`. Returning the union
 * directly (instead of a Result) is deliberate — "inactive" is a
 * valid, typed answer to the question "is this token live?", not a
 * failure of the introspection call itself.
 *
 * The Cloudflare-runtime shell (`PipelinesSessionEndpoint extends
 * WorkerEntrypoint`) lives in `session-rpc-entrypoint.ts` so this file
 * stays importable from `bun test`.
 */

import type { OidcSessionClaims } from "@devpad/core/services/pipelines";
import type { Result } from "@f0rbit/corpus";
import type { SessionIntrospectionInput, SessionIntrospectionResult } from "@devpad/schema/contracts";

export type SessionIntrospectError = { reason: string };

/**
 * Minimal verifier surface. Structurally satisfied by the production
 * `SessionSigner` (`providers/session-signer.ts`) — the signer doubles
 * as the verifier (HS256, single issuer).
 */
export type SessionIntrospector = {
	verify(token: string): Promise<Result<OidcSessionClaims, SessionIntrospectError>>;
};

/**
 * Structural contract the main Worker's `PIPELINES_SESSIONS` binding
 * resolves against. Re-declared structurally on the consumer side
 * (mirroring the `PipelinesGrantsRPC` pattern) so the main Worker
 * doesn't need a workspace import on `@devpad/pipelines`.
 */
export type PipelinesSessionsRPC = {
	introspect(input: SessionIntrospectionInput): Promise<SessionIntrospectionResult>;
};

/**
 * Introspect a session token against the injected verifier. Expired,
 * tampered, malformed and foreign-audience tokens all land on the
 * `active: false` branch with the verifier's reason string.
 *
 * A verified session whose claims carry no `package_ids` is rejected:
 * the `check` principal is always package-bound, and the consumer's
 * allowlist logic depends on the list being meaningful.
 */
export const introspect_session = async (
	verifier: SessionIntrospector,
	token: string,
	is_trusted: (claims: OidcSessionClaims) => Promise<boolean>,
): Promise<SessionIntrospectionResult> => {
	if (typeof token !== "string" || token === "") {
		return { active: false, reason: "token is required" };
	}
	const verified = await verifier.verify(token);
	if (!verified.ok) {
		return { active: false, reason: verified.error.reason };
	}
	const claims = verified.value;
	if (claims.package_ids.length === 0) {
		return { active: false, reason: "session carries no package_ids" };
	}
	if (!(await is_trusted(claims))) {
		return { active: false, reason: "session was not minted for an operator" };
	}
	return {
		active: true,
		sub: claims.sub,
		scope: claims.scope,
		package_ids: claims.package_ids,
		trust_policy_id: claims.trust_policy_id,
		expires_at: new Date(claims.exp * 1000).toISOString(),
	};
};
