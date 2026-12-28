/**
 * @module pipelines/check-session-route
 *
 * Admin-only `POST /auth/check-session` — the local operator path for
 * the zero-secret `check` identity (verification-hardening 3.3,
 * decision D3). Mints an orchestrator-signed session whose scope is
 * EXACTLY `["check:read"]`, bound to the requested `package_id`, so a
 * local `check` run can authenticate against the main Worker without
 * any new credential: the operator already holds the admin bearer
 * (`PIPELINES_TOKEN`) in `.env`.
 *
 * This route is the only way a session is minted outside
 * `POST /auth/github-oidc`. It reuses that route's `sign_session` dep:
 * when the OIDC bundle isn't wired (or the signing key isn't bound)
 * the route fails closed with 503 `auth_unavailable`.
 *
 * Auth contract:
 * - no bearer            → 401 (auth gate error surfaces verbatim)
 * - session bearer       → 403 — a session holder must never be able
 *                          to mint sessions (same reasoning as the
 *                          admin-only `/oidc-trust` routes)
 * - admin bearer         → 200 with the minted session
 * - gate unset           → 503 `auth_unavailable` (fail closed)
 */

import { CHECK_SESSION_POLICY_ID, CHECK_SESSION_SUBJECT } from "@devpad/core/services/pipelines";
import type { OidcSessionClaims } from "@devpad/core/services/pipelines";
import { z } from "zod";
import { read_json } from "./record";
import type { RoutesDeps } from "./routes";

export const check_session_body = z.object({
	package_id: z.string().min(1),
});

const CHECK_SESSION_TTL_SECONDS = 900;

const json_envelope = (status: number, body: unknown): Response =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});

/**
 * Build the claims for an operator-minted check session. There is no
 * GitHub OIDC token behind this mint (that's the point — the operator
 * is the actor), so the audit block carries the operator marker.
 */
const build_check_session_claims = (package_id: string, now_seconds: number): OidcSessionClaims => ({
	iss: "devpad-pipelines",
	aud: "devpad-pipelines",
	iat: now_seconds,
	exp: now_seconds + CHECK_SESSION_TTL_SECONDS,
	jti: crypto.randomUUID(),
	sub: `package:${package_id}`,
	scope: ["check:read"],
	package_ids: [package_id],
	trust_policy_id: CHECK_SESSION_POLICY_ID,
	oidc: {
		sub: CHECK_SESSION_SUBJECT,
		repository: "local",
		ref: null,
		sha: null,
		run_id: null,
		actor: null,
	},
});

export const apply_check_session = async (request: Request, deps: RoutesDeps): Promise<Response> => {
	if (deps.auth === undefined) {
		return json_envelope(503, {
			ok: false,
			error: { code: "auth_unavailable", message: "auth gate not configured on this Worker" },
		});
	}
	const check = await deps.auth.check(request);
	if (!check.ok) {
		const status = check.error.code === "auth_unavailable" ? 503 : 401;
		return json_envelope(status, { ok: false, error: check.error });
	}
	if (check.value.kind !== "admin") {
		return json_envelope(403, {
			ok: false,
			error: {
				code: "forbidden",
				message: "check sessions are minted with the admin bearer only; session tokens cannot mint sessions",
			},
		});
	}

	if (deps.oidc === undefined) {
		return json_envelope(503, {
			ok: false,
			error: { code: "auth_unavailable", message: "OIDC session signing not configured on this Worker" },
		});
	}

	const parsed = check_session_body.safeParse(await read_json(request));
	if (!parsed.success) {
		return json_envelope(400, {
			ok: false,
			error: {
				code: "invalid_request",
				message: "body must be JSON with a non-empty package_id",
				issues: parsed.error.issues,
			},
		});
	}

	const claims = build_check_session_claims(parsed.data.package_id, Math.floor(Date.now() / 1000));
	const signed = await deps.oidc.sign_session(claims);
	if (!signed.ok) {
		return json_envelope(503, { ok: false, error: { code: "auth_unavailable", message: signed.error.reason } });
	}

	return json_envelope(200, {
		ok: true,
		value: {
			session_token: signed.value,
			expires_at: new Date(claims.exp * 1000).toISOString(),
			scope: claims.scope,
			package_ids: claims.package_ids,
			trust_policy_id: claims.trust_policy_id,
		},
	});
};
