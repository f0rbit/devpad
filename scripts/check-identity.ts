/**
 * @module scripts/check-identity
 *
 * Phase 3 (task 3.7): acquire the read-only `check` session the `check`
 * verb authenticates with. Two paths, both ending in the SAME session
 * shape (scope exactly `["check:read"]`, package-bound):
 *
 * - CI: `ACTIONS_ID_TOKEN_REQUEST_URL` + `ACTIONS_ID_TOKEN_REQUEST_TOKEN`
 *   are present → request a GitHub OIDC token (audience = the orchestrator
 *   URL) and exchange it at `POST /auth/github-oidc`. The exchange IS the
 *   real-OIDC proof, so a failing exchange is a failure, never a skip.
 * - local operator: `PIPELINES_TOKEN` (env only — this script never reads
 *   `.env` files) → admin `POST /auth/check-session`.
 * - neither → hard failure "no identity available". Never a skip.
 *
 * Tokens are returned to the caller and NEVER printed here: error
 * messages carry the wire error's `code` (and a truncated, server-written
 * `message` — our own orchestrator's diagnostics, not token material).
 */
import { err, ok, try_catch_async, type Result } from "@f0rbit/corpus";
import {
	oidc_exchange_response,
	oidc_exchange_success,
	CHECK_SESSION_SCOPE,
	wire_error,
} from "@devpad/schema/contracts";
import { z } from "zod";

export type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export type CheckIdentity = {
	session_token: string;
	source: "oidc" | "operator";
	expires_at: string;
	scope: readonly string[];
};

export type IdentityError =
	| { kind: "no_identity"; message: string }
	| { kind: "request_failed"; message: string }
	| { kind: "exchange_failed"; message: string }
	| { kind: "bad_response"; message: string };

/** `POST /auth/check-session` responds with the same value shape as the OIDC exchange. */
export const check_session_response = z.union([
	z.object({ ok: z.literal(true), value: oidc_exchange_success }),
	wire_error,
]);

export type IdentityEnv = {
	ci_token_url?: string;
	ci_token?: string;
	pipelines_token?: string;
};

const NO_IDENTITY: IdentityError = {
	kind: "no_identity",
	message:
		"no identity available: set PIPELINES_TOKEN (local operator) or run in GitHub Actions with permissions.id-token: write",
};

const github_oidc_token_schema = z.object({ value: z.string().min(1) });

const fetch_json_body = async (
	do_fetch: FetchFn,
	url: string,
	init?: RequestInit,
): Promise<Result<unknown, IdentityError>> =>
	try_catch_async(
		() => do_fetch(url, init).then((response) => response.json()),
		(error): IdentityError => ({
			kind: "request_failed",
			message: `${new URL(url).host} unreachable: ${error instanceof Error ? error.message : String(error)}`,
		}),
	);

const zod_issues = (error: z.ZodError): string =>
	error.issues
		.slice(0, 3)
		.map((issue) => issue.path.map(String).join(".") || "(root)")
		.join(", ");

const exchange_via_oidc = async (input: {
	do_fetch: FetchFn;
	orchestrator_base: string;
	package_id: string;
	ci_token_url: string;
	ci_token: string;
}): Promise<Result<CheckIdentity, IdentityError>> => {
	const separator = input.ci_token_url.includes("?") ? "&" : "?";
	const token_url = `${input.ci_token_url}${separator}audience=${encodeURIComponent(input.orchestrator_base)}`;
	const token_body = await fetch_json_body(input.do_fetch, token_url, {
		headers: { Authorization: `Bearer ${input.ci_token}`, accept: "application/json" },
	});
	if (!token_body.ok) return err(token_body.error);
	const token_parsed = github_oidc_token_schema.safeParse(token_body.value);
	if (!token_parsed.success)
		return err({
			kind: "bad_response",
			message: `GitHub OIDC token response missing "value": ${zod_issues(token_parsed.error)}`,
		});

	const exchange_body = await fetch_json_body(input.do_fetch, `${input.orchestrator_base}/auth/github-oidc`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			jwt: token_parsed.data.value,
			package_id: input.package_id,
			requested_scope: [CHECK_SESSION_SCOPE],
		}),
	});
	if (!exchange_body.ok) return err(exchange_body.error);
	return parse_session_envelope(exchange_body.value, "oidc");
};

const exchange_via_operator = async (input: {
	do_fetch: FetchFn;
	orchestrator_base: string;
	package_id: string;
	pipelines_token: string;
}): Promise<Result<CheckIdentity, IdentityError>> => {
	const body = await fetch_json_body(input.do_fetch, `${input.orchestrator_base}/auth/check-session`, {
		method: "POST",
		headers: { Authorization: `Bearer ${input.pipelines_token}`, "content-type": "application/json" },
		body: JSON.stringify({ package_id: input.package_id }),
	});
	if (!body.ok) return err(body.error);
	return parse_session_envelope(body.value, "operator");
};

const parse_session_envelope = (body: unknown, source: "oidc" | "operator"): Result<CheckIdentity, IdentityError> => {
	const parsed = source === "oidc" ? oidc_exchange_response.safeParse(body) : check_session_response.safeParse(body);
	if (!parsed.success)
		return err({ kind: "bad_response", message: `session exchange response malformed: ${zod_issues(parsed.error)}` });
	if (!parsed.data.ok) {
		const message = parsed.data.error.message ?? "";
		return err({
			kind: "exchange_failed",
			message: `session exchange denied: ${parsed.data.error.code}${message === "" ? "" : ` — ${message.slice(0, 200)}`}`,
		});
	}
	const value = parsed.data.value;
	if (!value.scope.includes(CHECK_SESSION_SCOPE))
		return err({
			kind: "exchange_failed",
			message: `session lacks "${CHECK_SESSION_SCOPE}" (granted: ${value.scope.join(", ")})`,
		});
	return ok({ session_token: value.session_token, source, expires_at: value.expires_at, scope: value.scope });
};

/**
 * Acquire the check session. `package_id` defaults to `devpad` at the CLI
 * shell; env values are passed in explicitly (the shell reads
 * `process.env`, this function stays pure over its inputs).
 */
export const acquire_check_identity = async (input: {
	orchestrator_base: string;
	package_id?: string;
	env: IdentityEnv;
	fetch?: FetchFn;
}): Promise<Result<CheckIdentity, IdentityError>> => {
	const do_fetch = input.fetch ?? fetch;
	const package_id = input.package_id ?? "devpad";
	if (input.env.ci_token_url !== undefined && input.env.ci_token !== undefined)
		return exchange_via_oidc({
			do_fetch,
			orchestrator_base: input.orchestrator_base,
			package_id,
			ci_token_url: input.env.ci_token_url,
			ci_token: input.env.ci_token,
		});
	if (input.env.pipelines_token !== undefined)
		return exchange_via_operator({
			do_fetch,
			orchestrator_base: input.orchestrator_base,
			package_id,
			pipelines_token: input.env.pipelines_token,
		});
	return err(NO_IDENTITY);
};
