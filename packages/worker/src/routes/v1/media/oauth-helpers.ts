import { oauth as core_oauth } from "@devpad/core/auth";
import type { Database, AppContext as MediaAppContext } from "@devpad/core/services/media";
import { secrets, uuid } from "@devpad/core/services/media";
import { accounts, profiles } from "@devpad/schema/media";
import { err, ok, type Result, try_catch, try_catch_async } from "@f0rbit/corpus";
import { and, eq, or } from "drizzle-orm";
import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import type { AppContext, AuthUser, OAuthSecrets } from "../../../bindings.js";
import {
	http_media_oauth,
	MEDIA_OAUTH_PLATFORMS,
	type MediaOAuthPlatform,
	type MediaOAuthProvider,
	type MediaOAuthTokens,
	type MediaOAuthUser,
} from "./oauth-provider.js";

type HonoContext = Context<AppContext>;

/* ─── Signed state ───────────────────────────────────────────────── */

export const OAUTH_STATE_TTL_SECONDS = 60 * 10;
export const OAUTH_NONCE_COOKIE = "media_oauth_nonce";
export const OAUTH_NONCE_COOKIE_PATH = "/api/auth/platforms";
const STATE_KEY_INFO = "media-oauth-state";

const media_oauth_state_schema = z.object({
	user_id: z.string().min(1),
	profile_id: z.string().min(1),
	platform: z.enum(MEDIA_OAUTH_PLATFORMS),
	nonce: z.string().min(1),
	exp: z.number().int(),
	byo: z.boolean().optional(),
	code_verifier: z.string().optional(),
});

export type MediaOAuthState = z.infer<typeof media_oauth_state_schema>;

export type OAuthStateError =
	| { kind: "missing_state" }
	| { kind: "malformed_state" }
	| { kind: "bad_signature" }
	| { kind: "expired" }
	| { kind: "platform_mismatch" }
	| { kind: "missing_nonce" }
	| { kind: "nonce_mismatch" }
	| { kind: "key_unavailable"; message: string };

const encoder = new TextEncoder();

const base64url_encode = (bytes: Uint8Array): string =>
	btoa(String.fromCharCode(...bytes))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");

const base64url_decode = (text: string): Result<Uint8Array<ArrayBuffer>, OAuthStateError> =>
	try_catch(
		() => {
			const padded = text.replace(/-/g, "+").replace(/_/g, "/");
			const binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
			const bytes = new Uint8Array(new ArrayBuffer(binary.length));
			for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
			return bytes;
		},
		(): OAuthStateError => ({ kind: "malformed_state" }),
	);

/** HMAC-SHA256 key derived via HKDF from the existing ENCRYPTION_KEY — no new secret. */
const derive_state_key = (encryption_key: string): Promise<Result<CryptoKey, OAuthStateError>> =>
	try_catch_async(
		async () => {
			const base = await crypto.subtle.importKey("raw", encoder.encode(encryption_key), "HKDF", false, ["deriveKey"]);
			return crypto.subtle.deriveKey(
				{ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: encoder.encode(STATE_KEY_INFO) },
				base,
				{ name: "HMAC", hash: "SHA-256", length: 256 },
				false,
				["sign", "verify"],
			);
		},
		(e: unknown): OAuthStateError => ({ kind: "key_unavailable", message: String(e) }),
	);

export const sign_oauth_state = async (
	encryption_key: string,
	payload: MediaOAuthState,
): Promise<Result<string, OAuthStateError>> => {
	const key = await derive_state_key(encryption_key);
	if (!key.ok) return key;
	const body = base64url_encode(encoder.encode(JSON.stringify(payload)));
	const signature = await try_catch_async(
		() => crypto.subtle.sign("HMAC", key.value, encoder.encode(body)),
		(e: unknown): OAuthStateError => ({ kind: "key_unavailable", message: String(e) }),
	);
	if (!signature.ok) return signature;
	return ok(`${body}.${base64url_encode(new Uint8Array(signature.value))}`);
};

const constant_time_equal = (a: string, b: string): boolean => {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return diff === 0;
};

const parse_state_body = (body: string): Result<MediaOAuthState, OAuthStateError> => {
	const bytes = base64url_decode(body);
	if (!bytes.ok) return bytes;
	const parsed = try_catch(
		() => media_oauth_state_schema.safeParse(JSON.parse(new TextDecoder().decode(bytes.value))),
		(): OAuthStateError => ({ kind: "malformed_state" }),
	);
	if (!parsed.ok) return parsed;
	if (!parsed.value.success) return err({ kind: "malformed_state" });
	return ok(parsed.value.data);
};

export type VerifyStateInput = {
	platform: MediaOAuthPlatform;
	/** The nonce cookie's value — the state is only valid in the browser that started the connect. */
	nonce: string | undefined;
	now_ms: number;
};

export const verify_oauth_state = async (
	encryption_key: string,
	state: string | undefined,
	input: VerifyStateInput,
): Promise<Result<MediaOAuthState, OAuthStateError>> => {
	if (!state) return err({ kind: "missing_state" });
	const parts = state.split(".");
	if (parts.length !== 2) return err({ kind: "malformed_state" });
	const [body, signature_text] = parts;
	const signature = base64url_decode(signature_text);
	if (!signature.ok) return signature;
	const key = await derive_state_key(encryption_key);
	if (!key.ok) return key;
	const valid = await try_catch_async(
		() => crypto.subtle.verify("HMAC", key.value, signature.value, encoder.encode(body)),
		(e: unknown): OAuthStateError => ({ kind: "key_unavailable", message: String(e) }),
	);
	if (!valid.ok) return valid;
	if (!valid.value) return err({ kind: "bad_signature" });

	const payload = parse_state_body(body);
	if (!payload.ok) return payload;
	if (payload.value.exp * 1000 <= input.now_ms) return err({ kind: "expired" });
	if (payload.value.platform !== input.platform) return err({ kind: "platform_mismatch" });
	if (!input.nonce) return err({ kind: "missing_nonce" });
	if (!constant_time_equal(payload.value.nonce, input.nonce)) return err({ kind: "nonce_mismatch" });
	return ok(payload.value);
};

const state_error_status = (error: OAuthStateError): 400 | 500 => (error.kind === "key_unavailable" ? 500 : 400);

/* ─── Redirects + URIs ───────────────────────────────────────────── */

const MEDIA_DEV_ORIGIN = "http://localhost:3003";
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * The media app's origin, derived from `frontend_url` (never from the request):
 * the unified edge serves media on the `media.` subdomain of the main host
 * (`devpad.tools` → `media.devpad.tools`, `staging.devpad.tools` →
 * `media.staging.devpad.tools`); local dev runs the media app on :3003.
 */
export const media_frontend_url = (frontend_url: string): string => {
	const parsed = try_catch(
		() => new URL(frontend_url),
		() => null,
	);
	if (!parsed.ok || LOOPBACK_HOSTS.has(parsed.value.hostname)) return MEDIA_DEV_ORIGIN;
	if (parsed.value.hostname.startsWith("media.")) return parsed.value.origin;
	return `${parsed.value.protocol}//media.${parsed.value.host}`;
};

/** `<media origin>/connections?…` — keeps the profile in view when the caller knows it. */
const connections_url = (c: HonoContext, outcome: Record<string, string>, profile_slug?: string): string => {
	const params = new URLSearchParams(profile_slug ? { profile: profile_slug, ...outcome } : outcome);
	return `${media_frontend_url(c.get("config").frontend_url)}/connections?${params.toString()}`;
};

export const redirectWithError = (
	c: HonoContext,
	platform: MediaOAuthPlatform,
	error_code: string,
	profile_slug?: string,
): Response => c.redirect(connections_url(c, { error: `${platform}_${error_code}` }, profile_slug));

export const redirectWithSuccess = (c: HonoContext, platform: MediaOAuthPlatform, profile_slug?: string): Response =>
	c.redirect(connections_url(c, { success: platform }, profile_slug));

/** The platform's callback on the api_url host; GitHub's comes from the shared `github_redirect_uris`. */
export const media_redirect_uri = (api_url: string, platform: MediaOAuthPlatform): string =>
	platform === "github"
		? core_oauth.github_redirect_uris(api_url).media
		: `${api_url.replace(/\/+$/, "")}/api/auth/platforms/${platform}/callback`;

/* ─── Session + profile ──────────────────────────────────────────── */

/** A live browser session only — API keys and check principals can never connect accounts. */
const live_session_user = (c: HonoContext): AuthUser | null => {
	const user = c.get("user");
	if (!user || c.get("auth_channel") !== "user" || c.get("session") === null) return null;
	return user;
};

type OwnedProfile = { id: string; slug: string };

const owned_profile = (
	db: Database,
	user_id: string,
	id_or_slug: string,
): Promise<Result<OwnedProfile | null, string>> =>
	try_catch_async(
		async () => {
			const row = await db
				.select({ id: profiles.id, slug: profiles.slug })
				.from(profiles)
				.where(and(eq(profiles.user_id, user_id), or(eq(profiles.id, id_or_slug), eq(profiles.slug, id_or_slug))))
				.get();
			return row ?? null;
		},
		(e: unknown) => String(e),
	);

export type ConnectStart = { user_id: string; profile_id: string; profile_slug: string; ctx: MediaAppContext };

const media_unavailable = (c: HonoContext): Response => c.json({ error: "media_unavailable" }, 503);

/**
 * Entry guard for every `/api/auth/platforms/<platform>` connect route:
 * 401 without a live browser session (there is no `?key=` path any more),
 * then the requested profile must belong to that session's user.
 */
export const begin_connect = async (
	c: HonoContext,
	platform: MediaOAuthPlatform,
): Promise<Result<ConnectStart, Response>> => {
	const user = live_session_user(c);
	if (!user)
		return err(c.json({ error: "unauthorized", message: "Connecting an account needs a browser session" }, 401));

	const id_or_slug = c.req.query("profile_id") ?? c.req.query("profile");
	if (!id_or_slug) return err(redirectWithError(c, platform, "no_profile"));

	const ctx = c.get("mediaContext");
	if (!ctx) return err(media_unavailable(c));
	const profile = await owned_profile(ctx.db, user.id, id_or_slug);
	if (!profile.ok) {
		c.get("log")?.error("media_oauth_profile_lookup_failed", undefined, { platform, error: profile.error });
		return err(redirectWithError(c, platform, "invalid_profile"));
	}
	if (profile.value === null) return err(redirectWithError(c, platform, "invalid_profile"));
	return ok({ user_id: user.id, profile_id: profile.value.id, profile_slug: profile.value.slug, ctx });
};

export type StateExtras = Pick<MediaOAuthState, "byo" | "code_verifier">;

/** Signs the state and sets its nonce cookie (HttpOnly, SameSite=Lax, host-only on api_url, 10 minutes). */
export const issue_oauth_state = async (
	c: HonoContext,
	platform: MediaOAuthPlatform,
	start: ConnectStart,
	extras: StateExtras = {},
): Promise<Result<string, Response>> => {
	const nonce = crypto.randomUUID();
	const config = c.get("config");
	const signed = await sign_oauth_state(config.encryption_key, {
		...extras,
		user_id: start.user_id,
		profile_id: start.profile_id,
		platform,
		nonce,
		exp: Math.floor(Date.now() / 1000) + OAUTH_STATE_TTL_SECONDS,
	});
	if (!signed.ok) {
		c.get("log")?.error("media_oauth_state_sign_failed", undefined, { platform, reason: signed.error.kind });
		return err(c.json({ error: "oauth_state_unavailable" }, 500));
	}
	setCookie(c, OAUTH_NONCE_COOKIE, nonce, {
		path: OAUTH_NONCE_COOKIE_PATH,
		secure: config.environment !== "development",
		httpOnly: true,
		sameSite: "Lax",
		maxAge: OAUTH_STATE_TTL_SECONDS,
	});
	return ok(signed.value);
};

/* ─── Account upsert ─────────────────────────────────────────────── */

export type OAuthError =
	| { kind: "token_exchange_failed"; message: string }
	| { kind: "user_fetch_failed"; message: string }
	| { kind: "encryption_failed"; message: string }
	| { kind: "db_error"; message: string };

export const calculateTokenExpiry = (expires_in: number | undefined, now: Date = new Date()): string | null =>
	expires_in ? new Date(now.getTime() + expires_in * 1000).toISOString() : null;

type EncryptedTokens = { access: string; refresh: string | null };

const encrypt_tokens = async (
	tokens: MediaOAuthTokens,
	encryption_key: string,
): Promise<Result<EncryptedTokens, OAuthError>> => {
	const access = await secrets.encrypt(tokens.access_token, encryption_key);
	if (!access.ok) return err({ kind: "encryption_failed", message: "Failed to encrypt access token" });
	if (!tokens.refresh_token) return ok({ access: access.value, refresh: null });
	const refresh = await secrets.encrypt(tokens.refresh_token, encryption_key);
	if (!refresh.ok) return err({ kind: "encryption_failed", message: "Failed to encrypt refresh token" });
	return ok({ access: access.value, refresh: refresh.value });
};

export const upsertOAuthAccount = async (
	db: Database,
	encryption_key: string,
	profile_id: string,
	platform: MediaOAuthPlatform,
	user: MediaOAuthUser,
	tokens: MediaOAuthTokens,
): Promise<Result<string, OAuthError>> => {
	const encrypted = await encrypt_tokens(tokens, encryption_key);
	if (!encrypted.ok) return encrypted;
	const now_date = new Date();
	const now = now_date.toISOString();
	const token_fields = {
		access_token_encrypted: encrypted.value.access,
		refresh_token_encrypted: encrypted.value.refresh,
		token_expires_at: calculateTokenExpiry(tokens.expires_in, now_date),
		is_active: true,
		updated_at: now,
	};
	return try_catch_async(
		async () => {
			const existing = await db
				.select({ id: accounts.id })
				.from(accounts)
				.where(
					and(
						eq(accounts.profile_id, profile_id),
						eq(accounts.platform, platform),
						eq(accounts.platform_user_id, user.id),
					),
				)
				.get();
			if (existing) {
				await db.update(accounts).set(token_fields).where(eq(accounts.id, existing.id));
				return existing.id;
			}
			const account_id = uuid();
			await db.insert(accounts).values({
				...token_fields,
				id: account_id,
				profile_id,
				platform,
				platform_user_id: user.id,
				platform_username: user.username,
				created_at: now,
			});
			return account_id;
		},
		(e: unknown): OAuthError => ({ kind: "db_error", message: String(e) }),
	);
};

/* ─── Callback ───────────────────────────────────────────────────── */

export type PlatformSecrets = { clientId: string | undefined; clientSecret: string | undefined };

export type OAuthCallbackConfig = {
	platform: MediaOAuthPlatform;
	getSecrets: (secrets: OAuthSecrets) => PlatformSecrets;
	resolveSecrets?: (
		ctx: MediaAppContext,
		state: MediaOAuthState,
		env_secrets: PlatformSecrets,
	) => Promise<PlatformSecrets>;
	onSuccess?: (ctx: MediaAppContext, state: MediaOAuthState) => Promise<void>;
	requires_code_verifier?: boolean;
};

const media_oauth_provider = (c: HonoContext): MediaOAuthProvider => c.get("media_oauth") ?? http_media_oauth();

/**
 * Rejects (400) unless signature, expiry, platform and nonce cookie all
 * match, then (403) unless the LIVE session's user is the state's user and
 * still owns the state's profile. Only then is the code exchanged.
 */
export const createOAuthCallback = (config: OAuthCallbackConfig) => async (c: HonoContext) => {
	const { platform } = config;
	const log = c.get("log");
	const nonce = getCookie(c, OAUTH_NONCE_COOKIE);
	deleteCookie(c, OAUTH_NONCE_COOKIE, { path: OAUTH_NONCE_COOKIE_PATH });

	const denied = c.req.query("error");
	if (denied) {
		log?.warning("media_oauth_denied", { platform, error: denied });
		return redirectWithError(c, platform, "auth_denied");
	}
	const code = c.req.query("code");
	if (!code) return redirectWithError(c, platform, "no_code");

	const app_config = c.get("config");
	const state = await verify_oauth_state(app_config.encryption_key, c.req.query("state"), {
		platform,
		nonce,
		now_ms: Date.now(),
	});
	if (!state.ok) {
		log?.warning("media_oauth_state_rejected", { platform, reason: state.error.kind });
		return c.json({ error: `${platform}_invalid_state`, reason: state.error.kind }, state_error_status(state.error));
	}
	if (config.requires_code_verifier && !state.value.code_verifier) {
		log?.warning("media_oauth_state_rejected", { platform, reason: "missing_code_verifier" });
		return c.json({ error: `${platform}_invalid_state`, reason: "missing_code_verifier" }, 400);
	}

	const user = live_session_user(c);
	if (!user || user.id !== state.value.user_id) {
		log?.warning("media_oauth_session_mismatch", { platform, has_session: user !== null });
		return c.json({ error: `${platform}_session_mismatch` }, 403);
	}

	const ctx = c.get("mediaContext");
	if (!ctx) return media_unavailable(c);
	const profile = await owned_profile(ctx.db, user.id, state.value.profile_id);
	if (!profile.ok) {
		log?.error("media_oauth_profile_lookup_failed", undefined, { platform, error: profile.error });
		return redirectWithError(c, platform, "save_failed");
	}
	if (profile.value?.id !== state.value.profile_id) {
		log?.warning("media_oauth_profile_not_owned", { platform });
		return c.json({ error: `${platform}_profile_forbidden` }, 403);
	}
	const profile_slug = profile.value.slug;

	const env_secrets = config.getSecrets(c.get("oauth_secrets"));
	const { clientId, clientSecret } = config.resolveSecrets
		? await config.resolveSecrets(ctx, state.value, env_secrets)
		: env_secrets;
	if (!clientId || !clientSecret) return redirectWithError(c, platform, "not_configured", profile_slug);

	const provider = media_oauth_provider(c);
	const tokens = await provider.exchange_code({
		platform,
		code,
		redirect_uri: media_redirect_uri(app_config.api_url, platform),
		client_id: clientId,
		client_secret: clientSecret,
		code_verifier: state.value.code_verifier,
	});
	if (!tokens.ok) {
		log?.error("media_oauth_token_exchange_failed", undefined, { platform, message: tokens.error.message });
		return redirectWithError(c, platform, "token_failed", profile_slug);
	}

	const platform_user = await provider.fetch_user(platform, tokens.value.access_token);
	if (!platform_user.ok) {
		log?.error("media_oauth_user_fetch_failed", undefined, { platform, message: platform_user.error.message });
		return redirectWithError(c, platform, "user_failed", profile_slug);
	}

	const saved = await upsertOAuthAccount(
		ctx.db,
		ctx.encryptionKey,
		state.value.profile_id,
		platform,
		platform_user.value,
		tokens.value,
	);
	if (!saved.ok) {
		log?.error("media_oauth_save_failed", undefined, { platform, kind: saved.error.kind });
		return redirectWithError(c, platform, "save_failed", profile_slug);
	}

	if (config.onSuccess) await config.onSuccess(ctx, state.value);
	return redirectWithSuccess(c, platform, profile_slug);
};
