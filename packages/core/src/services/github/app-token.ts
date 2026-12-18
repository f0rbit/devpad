/**
 * GitHub App token minting (devpad-inbox task 1.2, AD-2). The ONLY module
 * allowed to touch the App private key: it signs a short-lived RS256 JWT
 * with WebCrypto and exchanges it at
 * `POST /app/installations/:id/access_tokens` for an installation token
 * scoped to exactly one installation, or an OAuth `code` for a user token
 * (AD-3's install claim). An eslint `no-restricted-imports` rule keeps it
 * importable only from `app-provider.ts` and its tests.
 *
 * GitHub hands out the App key as PKCS#1 (`BEGIN RSA PRIVATE KEY`); the
 * WebCrypto `importKey("pkcs8", ...)` path needs PKCS#8, so a PKCS#1 key is
 * rejected with a typed `invalid_key` error that names the one-line
 * conversion:
 *
 *   openssl pkcs8 -topk8 -nocrypt -in key.pem -out key-pkcs8.pem
 *
 * `clock` and `fetch` are injected (no ambient effects). Tokens are never
 * persisted or logged.
 */

import { err, ok, pipe, try_catch, type Result } from "@f0rbit/corpus";
import { z } from "zod";

export type Clock = () => number; // epoch ms

export const GITHUB_API_URL = "https://api.github.com";
export const GITHUB_OAUTH_TOKEN_URL = "https://github.com/login/oauth/access_token";

/**
 * The typed error union every GitHub App HTTP call maps into. `internal`
 * covers 5xx upstream responses; `retry_after` on `rate_limited` comes from
 * the `Retry-After` header (`null` when absent).
 */
export type GitHubAppError =
	| { kind: "rate_limited"; status: 429; message: string; retry_after: number | null }
	| { kind: "unauthorized"; status: number; message: string }
	| { kind: "not_found"; status: 404; message: string }
	| { kind: "validation"; status: number; message: string }
	| { kind: "internal"; status: number; message: string }
	| { kind: "network"; message: string }
	| { kind: "decode"; message: string }
	| { kind: "not_configured"; message: string };

/** What the minting path can produce on top of `GitHubAppError`. */
export type AppTokenError =
	| { kind: "invalid_input"; message: string }
	| { kind: "invalid_key"; message: string }
	| { kind: "not_configured"; message: string }
	| { kind: "upstream_error"; cause: GitHubAppError };

/** Shared first-issue helper for Zod failure messages. */
export const first_zod_message = (error: z.ZodError): string => error.issues[0]?.message ?? "invalid value";

/**
 * Flatten a token-minting error into the provider's error union. A bad key
 * IS a configuration problem (the message names the openssl conversion);
 * an invalid input (non-numeric id) is a validation failure; an upstream
 * error unwraps its cause.
 */
export const to_github_app_error = (error: AppTokenError): GitHubAppError => {
	if (error.kind === "upstream_error") return error.cause;
	if (error.kind === "invalid_input") return { kind: "validation", status: 400, message: error.message };
	return { kind: "not_configured", message: error.message };
};

export const response_message = (body: unknown, fallback: string): string =>
	body !== null && typeof body === "object" && "message" in body && typeof body.message === "string"
		? body.message
		: fallback;

/** Shared `.json()` boundary — the sanctioned pattern for f0rbit/require-schema-at-boundary. Callers still Zod-parse the result. */
export const parse_response_json = async (response: Response): Promise<Result<unknown, GitHubAppError>> =>
	pipe
		.try(
			async (): Promise<unknown> => response.json(),
			(cause): GitHubAppError => ({ kind: "decode", message: cause instanceof Error ? cause.message : String(cause) }),
		)
		.result();

export const build_error = (status: number, message: string, headers?: Headers): GitHubAppError => {
	if (status === 429) {
		const raw = headers?.get("retry-after");
		const parsed = raw !== null ? Number(raw) : Number.NaN;
		return { kind: "rate_limited", status: 429, message, retry_after: Number.isNaN(parsed) ? null : parsed };
	}
	// GitHub returns both 401 (bad credentials) and 403 (insufficient scope)
	// for auth failures — `status` carries the real code, `kind` is the
	// coarser classification callers actually branch on.
	if (status === 401 || status === 403) return { kind: "unauthorized", status, message };
	if (status === 404) return { kind: "not_found", status: 404, message };
	if (status >= 400 && status < 500) return { kind: "validation", status, message };
	return { kind: "internal", status, message };
};

// ---------------------------------------------------------------------------
// RS256 JWT (App JWT)
// ---------------------------------------------------------------------------

const TOKEN_USE_MARGIN_MS = 5 * 60 * 1000;
/** 9min — safely under GitHub's 10-minute JWT cap. */
const JWT_LIFETIME_S = 9 * 60;
/** Backdate `iat` by 60s to absorb clock skew with GitHub. */
const JWT_BACKDATE_S = 60;

const PKCS1_MARKER = "BEGIN RSA PRIVATE KEY";
const PKCS8_MARKER = "BEGIN PRIVATE KEY";
export const INSTALLATION_ID_PATTERN = /^\d+$/;

export const parse_pkcs8_pem = (pem: string): Result<Uint8Array<ArrayBuffer>, AppTokenError> => {
	if (pem.includes(PKCS1_MARKER))
		return err({
			kind: "invalid_key",
			message:
				"GITHUB_APP_PRIVATE_KEY is PKCS#1 ('BEGIN RSA PRIVATE KEY'); GitHub's downloaded App key needs conversion to PKCS#8: openssl pkcs8 -topk8 -nocrypt -in key.pem -out key-pkcs8.pem",
		});
	if (!pem.includes(PKCS8_MARKER))
		return err({
			kind: "invalid_key",
			message: "GITHUB_APP_PRIVATE_KEY is not a PKCS#8 PEM (expected 'BEGIN PRIVATE KEY')",
		});
	const pem_body = pem
		.replace(/\r/g, "")
		.split("\n")
		.filter((line) => !line.startsWith("-----"))
		.join("");
	return try_catch(
		() => Uint8Array.from(atob(pem_body.replace(/\s/g, "")), (char) => char.charCodeAt(0)),
		(cause): AppTokenError => ({
			kind: "invalid_key",
			message: `GITHUB_APP_PRIVATE_KEY body is not valid base64: ${
				cause instanceof Error ? cause.message : String(cause)
			}`,
		}),
	);
};

const bytes_to_base64url = (bytes: Uint8Array): string =>
	btoa(String.fromCharCode(...bytes))
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replaceAll("=", "");

const encode_jwt_part = (value: unknown): string => bytes_to_base64url(new TextEncoder().encode(JSON.stringify(value)));

const import_pkcs8_key = (der: Uint8Array<ArrayBuffer>): Promise<Result<CryptoKey, AppTokenError>> =>
	pipe
		.try(
			async (): Promise<CryptoKey> =>
				crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]),
			(cause): AppTokenError => ({
				kind: "invalid_key",
				message: `GITHUB_APP_PRIVATE_KEY could not be imported as PKCS#8 RSA: ${
					cause instanceof Error ? cause.message : String(cause)
				}`,
			}),
		)
		.result();

const sign_jwt = (key: CryptoKey, unsigned: string): Promise<Result<string, AppTokenError>> =>
	pipe
		.try(
			async (): Promise<ArrayBuffer> =>
				crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned)),
			(cause): AppTokenError => ({
				kind: "invalid_key",
				message: `JWT signing failed: ${cause instanceof Error ? cause.message : String(cause)}`,
			}),
		)
		.map((signature) => bytes_to_base64url(new Uint8Array(signature)))
		.result();

/**
 * Mint one App JWT. Pure — no cache, no fetch. `iat` = now − 60s,
 * `exp` = now + 9min (≤ GitHub's 10-minute cap). `clock` is epoch ms.
 */
export const app_jwt = async (
	app_id: string,
	pkcs8_pem: string,
	clock: Clock,
): Promise<Result<string, AppTokenError>> => {
	if (app_id.length === 0) return err({ kind: "invalid_input", message: "app_id must not be empty" });

	const pem = parse_pkcs8_pem(pkcs8_pem);
	if (!pem.ok) return pem;

	const key = await import_pkcs8_key(pem.value);
	if (!key.ok) return key;

	const now_s = Math.floor(clock() / 1000);
	const unsigned = `${encode_jwt_part({ alg: "RS256", typ: "JWT" })}.${encode_jwt_part({
		iss: app_id,
		iat: now_s - JWT_BACKDATE_S,
		exp: now_s + JWT_LIFETIME_S,
	})}`;

	const signature = await sign_jwt(key.value, unsigned);
	if (!signature.ok) return signature;
	return ok(`${unsigned}.${signature.value}`);
};

// ---------------------------------------------------------------------------
// Installation token exchange
// ---------------------------------------------------------------------------

export type MintedInstallationToken = {
	token: string;
	expires_at: string;
	/** Epoch ms after which the token must not be used: `expires_at − 5min`. */
	usable_until_ms: number;
};

/** GitHub's `expires_at` is an ISO timestamp; tolerate a missing/odd value
 * by never caching (usable_until 0) rather than failing a mint that
 * produced a real token. */
const installation_token_response_schema = z.object({
	token: z.string().min(1),
	expires_at: z.string().min(1),
});

export const mint_installation_token = async (
	app_id: string,
	private_key_pem: string,
	installation_id: string,
	clock: Clock,
	fetch_impl: typeof fetch,
): Promise<Result<MintedInstallationToken, AppTokenError>> => {
	if (!INSTALLATION_ID_PATTERN.test(installation_id))
		return err({ kind: "invalid_input", message: `installation_id must be numeric, got "${installation_id}"` });

	const jwt = await app_jwt(app_id, private_key_pem, clock);
	if (!jwt.ok) return jwt;

	const fetched = await pipe
		.try(
			() =>
				fetch_impl(`${GITHUB_API_URL}/app/installations/${installation_id}/access_tokens`, {
					method: "POST",
					headers: {
						authorization: `Bearer ${jwt.value}`,
						accept: "application/vnd.github+json",
						"user-agent": "devpad",
					},
				}),
			(cause): GitHubAppError => ({ kind: "network", message: cause instanceof Error ? cause.message : String(cause) }),
		)
		.result();
	if (!fetched.ok) return err({ kind: "upstream_error", cause: fetched.error });
	const response = fetched.value;

	const body = await parse_response_json(response);
	if (!response.ok) {
		const message = body.ok ? response_message(body.value, response.statusText) : response.statusText;
		return err({ kind: "upstream_error", cause: build_error(response.status, message, response.headers) });
	}
	if (!body.ok) return err({ kind: "upstream_error", cause: body.error });

	const parsed = installation_token_response_schema.safeParse(body.value);
	if (!parsed.success)
		return err({
			kind: "upstream_error",
			cause: {
				kind: "decode",
				message: `GitHub installation-token response failed validation: ${first_zod_message(parsed.error)}`,
			},
		});

	const expires_ms = Date.parse(parsed.data.expires_at);
	return ok({
		token: parsed.data.token,
		expires_at: parsed.data.expires_at,
		usable_until_ms: Number.isNaN(expires_ms) ? 0 : expires_ms - TOKEN_USE_MARGIN_MS,
	});
};

// ---------------------------------------------------------------------------
// User token (AD-3 install claim)
// ---------------------------------------------------------------------------

const user_token_response_schema = z.object({
	access_token: z.string().min(1),
	token_type: z.string().optional(),
	scope: z.string().optional(),
});

/**
 * Exchange an OAuth authorization `code` for a user-to-server token using
 * the App's client id/secret. The token is for the AD-3 verification calls
 * (GET /user, /user/installations, /user/memberships/orgs/:login) and is
 * NEVER stored, logged or reused.
 */
export const user_token_from_code = async (
	credentials: AppTokenCredentials,
	code: string,
	fetch_impl: typeof fetch,
): Promise<Result<string, AppTokenError>> => {
	if (credentials.client_id.length === 0 || credentials.client_secret.length === 0)
		return err({ kind: "not_configured", message: "GITHUB_APP_CLIENT_ID/GITHUB_APP_CLIENT_SECRET are not configured" });
	if (code.length === 0) return err({ kind: "invalid_input", message: "code must not be empty" });

	const fetched = await pipe
		.try(
			() =>
				fetch_impl(GITHUB_OAUTH_TOKEN_URL, {
					method: "POST",
					headers: {
						accept: "application/vnd.github+json",
						"content-type": "application/json",
						"user-agent": "devpad",
					},
					body: JSON.stringify({ client_id: credentials.client_id, client_secret: credentials.client_secret, code }),
				}),
			(cause): GitHubAppError => ({ kind: "network", message: cause instanceof Error ? cause.message : String(cause) }),
		)
		.result();
	if (!fetched.ok) return err({ kind: "upstream_error", cause: fetched.error });
	const response = fetched.value;

	const body = await parse_response_json(response);
	if (!response.ok) {
		const message = body.ok ? response_message(body.value, response.statusText) : response.statusText;
		return err({ kind: "upstream_error", cause: build_error(response.status, message, response.headers) });
	}
	if (!body.ok) return err({ kind: "upstream_error", cause: body.error });

	const parsed = user_token_response_schema.safeParse(body.value);
	if (!parsed.success)
		return err({
			kind: "upstream_error",
			cause: {
				kind: "decode",
				message: `GitHub user-token response failed validation: ${first_zod_message(parsed.error)}`,
			},
		});
	return ok(parsed.data.access_token);
};

// ---------------------------------------------------------------------------
// Token source (in-isolate cache, keyed per installation)
// ---------------------------------------------------------------------------

export type AppTokenCredentials = {
	app_id: string;
	/** PKCS#8 PEM — the App private key. */
	private_key: string;
	client_id: string;
	client_secret: string;
};

export type AppTokenSource = {
	/** App JWT for App-level calls (e.g. `GET /app/installations/:id`). */
	jwt(): Promise<Result<string, AppTokenError>>;
	/** Cached in-isolate per installation until `expires_at − 5min`; a miss mints a new token. */
	installation_token(installation_id: string): Promise<Result<string, AppTokenError>>;
	/** OAuth code → user-to-server token (AD-3); the token is never cached. */
	user_token_from_code(code: string): Promise<Result<string, AppTokenError>>;
};

// ---------------------------------------------------------------------------
// Module-scope installation-token cache (task 6.3, L5)
//
// The cache lives at MODULE scope, keyed by installation id, so every
// per-request provider instance in the same isolate shares it — a token is
// minted once per installation per isolate, not once per request. The
// same `expires_at − 5min` rule applies. Eviction hooks:
//
// - `evict_installation_token(id)` — `new_permissions_accepted`,
//   `installation.deleted` and `release_claim` call this (task 6.3's
//   contract; the call sites live in `installations.ts`).
// - `reset_installation_token_cache()` — test seam; tests that count
//   mints must clear the isolate-level cache between cases.
// ---------------------------------------------------------------------------

const installation_token_cache = new Map<string, { token: string; usable_until_ms: number }>();

export const evict_installation_token = (installation_id: string): void => {
	installation_token_cache.delete(installation_id);
};

/** Test seam — clears the isolate-level cache so mint counts start at zero. */
export const reset_installation_token_cache = (): void => {
	installation_token_cache.clear();
};

/**
 * Factory over `mint_installation_token` + `user_token_from_code`. The
 * cache is the MODULE-scope Map keyed by installation_id — one rate/token
 * pool per installation, never a shared slot, shared across every source
 * instance in the isolate. Configuration problems (missing vars/secrets)
 * surface as typed `not_configured` errors — never a throw.
 */
export const create_app_token_source = (
	credentials: AppTokenCredentials,
	deps: { clock: Clock; fetch_impl: typeof fetch },
): AppTokenSource => {
	return {
		async jwt(): Promise<Result<string, AppTokenError>> {
			if (credentials.app_id.length === 0)
				return err({ kind: "not_configured", message: "GITHUB_APP_ID is not configured" });
			if (credentials.private_key.length === 0)
				return err({ kind: "not_configured", message: "GITHUB_APP_PRIVATE_KEY is not provisioned" });
			return app_jwt(credentials.app_id, credentials.private_key, deps.clock);
		},

		async installation_token(installation_id): Promise<Result<string, AppTokenError>> {
			const cached = installation_token_cache.get(installation_id);
			if (cached !== undefined && cached.usable_until_ms > deps.clock()) return ok(cached.token);

			if (!INSTALLATION_ID_PATTERN.test(installation_id))
				return err({ kind: "invalid_input", message: `installation_id must be numeric, got "${installation_id}"` });
			if (credentials.app_id.length === 0)
				return err({ kind: "not_configured", message: "GITHUB_APP_ID is not configured" });
			if (credentials.private_key.length === 0)
				return err({ kind: "not_configured", message: "GITHUB_APP_PRIVATE_KEY is not provisioned" });

			const minted = await mint_installation_token(
				credentials.app_id,
				credentials.private_key,
				installation_id,
				deps.clock,
				deps.fetch_impl,
			);
			if (!minted.ok) return minted;

			installation_token_cache.set(installation_id, {
				token: minted.value.token,
				usable_until_ms: minted.value.usable_until_ms,
			});
			return ok(minted.value.token);
		},

		async user_token_from_code(code): Promise<Result<string, AppTokenError>> {
			return user_token_from_code(credentials, code, deps.fetch_impl);
		},
	};
};
