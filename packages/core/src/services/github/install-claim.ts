/**
 * The verified install claim (devpad-inbox task 1.5, AD-3; hardened by
 * phase 6, AD-23). GitHub documents that the `installation_id` on the setup
 * redirect is attacker-controllable, so a claim is only ever made after:
 *
 * 1. the signed state + nonce cookie + live session user all agree
 *    (mirroring the media-connect state contract — HKDF off the existing
 *    ENCRYPTION_KEY, no new secret);
 * 2. the OAuth `code` is exchanged for a user-to-server token that is used
 *    IN MEMORY ONLY and never persisted, logged or reported anywhere;
 * 3. the token proves the GitHub identity, the installation's presence in
 *    `GET /user/installations`, and (for organizations) the admin role
 *    with an ACTIVE membership state — a pending invite is rejected.
 *
 * AD-23 additions: the claimant's GitHub login is recorded (`claimed_login`
 * from `GET /user`), org claims stamp `membership_checked_at` (the claim is
 * itself a verification), every repo is re-bound through `bind_repo_sync`
 * keeping a mapping only when `tenant_project` accepts it for the NEW
 * claimant, and the user token is REVOKED (best effort,
 * `DELETE /applications/{client_id}/token`) on every exit.
 *
 * After a claim the only stored facts are the `github_installation` row's
 * own columns — the user token is dropped when this function returns.
 */

import { err, ok, try_catch, try_catch_async, type Result } from "@f0rbit/corpus";
import { z } from "zod";
import { and, eq, isNull } from "drizzle-orm";
import type { AuthUser } from "@devpad/schema/bindings";
import type { GithubInstallation } from "@devpad/schema";
import {
	GITHUB_ACCOUNT_TYPES,
	GITHUB_REPOSITORY_SELECTIONS,
	github_installation,
	github_repo_sync,
} from "@devpad/schema/database/schema";
import type { Database } from "@devpad/schema/database/types";
import { createLogger } from "../../utils/logger.js";
import { bind_repo_sync, tenant_project } from "./repo-map.js";
import { upsert_installation_row } from "./installations.js";
import type { GitHubAppProvider, GitHubAppError } from "./app-provider.js";

const log = createLogger("github:install-claim");

/* ─── Signed state ───────────────────────────────────────────────── */

export const INSTALL_STATE_TTL_SECONDS = 60 * 10;
export const INSTALL_NONCE_COOKIE = "github_install_nonce";
export const INSTALL_NONCE_COOKIE_PATH = "/api/v1/github";
const STATE_KEY_INFO = "github-app-install-state";

const install_state_schema = z.object({ user_id: z.string().min(1), nonce: z.string().min(1), exp: z.number().int() });

export type InstallState = z.infer<typeof install_state_schema>;

export type InstallStateError =
	| { kind: "missing_state" }
	| { kind: "malformed_state" }
	| { kind: "bad_signature" }
	| { kind: "expired" }
	| { kind: "missing_nonce" }
	| { kind: "nonce_mismatch" }
	| { kind: "key_unavailable"; message: string };

const encoder = new TextEncoder();

const base64url_encode = (bytes: Uint8Array): string =>
	btoa(String.fromCharCode(...bytes))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");

const base64url_decode = (text: string): Result<Uint8Array<ArrayBuffer>, InstallStateError> =>
	try_catch(
		(): Uint8Array<ArrayBuffer> => {
			const padded = text.replace(/-/g, "+").replace(/_/g, "/");
			const binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
			const bytes = new Uint8Array(new ArrayBuffer(binary.length));
			for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
			return bytes;
		},
		(): InstallStateError => ({ kind: "malformed_state" }),
	);

const constant_time_equal = (a: string, b: string): boolean => {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return diff === 0;
};

/** HMAC-SHA256 key derived via HKDF from the existing ENCRYPTION_KEY — no new secret. */
const derive_state_key = async (encryption_key: string): Promise<CryptoKey> => {
	const base = await crypto.subtle.importKey("raw", encoder.encode(encryption_key), "HKDF", false, ["deriveKey"]);
	return crypto.subtle.deriveKey(
		{ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: encoder.encode(STATE_KEY_INFO) },
		base,
		{ name: "HMAC", hash: "SHA-256", length: 256 },
		false,
		["sign", "verify"],
	);
};

const parse_state_body = (body: string): Result<InstallState, InstallStateError> => {
	const bytes = base64url_decode(body);
	if (!bytes.ok) return bytes;
	const json = try_catch(
		(): unknown => JSON.parse(new TextDecoder().decode(bytes.value)),
		(): InstallStateError => ({ kind: "malformed_state" }),
	);
	if (!json.ok) return json;
	const parsed = install_state_schema.safeParse(json.value);
	return parsed.success ? ok(parsed.data) : err({ kind: "malformed_state" });
};

/** Signs `{ user_id, nonce, exp }` — `exp` is epoch seconds, now + 10 min. */
export const sign_install_state = async (
	encryption_key: string,
	payload: { user_id: string; nonce: string },
	now_s = Math.floor(Date.now() / 1000),
): Promise<Result<{ state: string; nonce: string }, InstallStateError>> => {
	const key = await try_catch_async(
		(): Promise<CryptoKey> => derive_state_key(encryption_key),
		(cause: unknown): InstallStateError => ({ kind: "key_unavailable", message: String(cause) }),
	);
	if (!key.ok) return key;
	const state: InstallState = { ...payload, exp: now_s + INSTALL_STATE_TTL_SECONDS };
	const body = base64url_encode(encoder.encode(JSON.stringify(state)));
	const signature = await crypto.subtle.sign("HMAC", key.value, encoder.encode(body));
	return ok({ state: `${body}.${base64url_encode(new Uint8Array(signature))}`, nonce: payload.nonce });
};

export type VerifyStateInput = {
	nonce: string | undefined;
	now_ms: number;
};

export const verify_install_state = async (
	encryption_key: string,
	state: string | undefined,
	input: VerifyStateInput,
): Promise<Result<InstallState, InstallStateError>> => {
	if (!state) return err({ kind: "missing_state" });
	const parts = state.split(".");
	if (parts.length !== 2) return err({ kind: "malformed_state" });
	const [body, signature_text] = parts;
	const signature = base64url_decode(signature_text);
	if (!signature.ok) return signature;
	const key = await try_catch_async(
		(): Promise<CryptoKey> => derive_state_key(encryption_key),
		(cause: unknown): InstallStateError => ({ kind: "key_unavailable", message: String(cause) }),
	);
	if (!key.ok) return key;
	const valid = await crypto.subtle.verify("HMAC", key.value, signature.value, encoder.encode(body));
	if (!valid) return err({ kind: "bad_signature" });
	const payload = parse_state_body(body);
	if (!payload.ok) return payload;
	if (payload.value.exp * 1000 <= input.now_ms) return err({ kind: "expired" });
	if (!input.nonce) return err({ kind: "missing_nonce" });
	if (!constant_time_equal(payload.value.nonce, input.nonce)) return err({ kind: "nonce_mismatch" });
	return ok(payload.value);
};

/* ─── The claim flow ─────────────────────────────────────────────── */

export type ClaimErrorCode =
	| "session_mismatch"
	| "invalid_state"
	| "token_exchange_failed"
	| "github_identity_mismatch"
	| "installation_not_accessible"
	| "not_org_admin"
	| "installation_already_claimed"
	| "provider_failed"
	| "not_configured";

export type ClaimError = { code: ClaimErrorCode; message: string };

export type ClaimInput = {
	/** The signed state query param. */
	state: string | undefined;
	/** The nonce cookie value the browser round-tripped. */
	nonce_cookie: string | undefined;
	/** The live session user (`auth_channel === "user"`); the route guards the channel. */
	session_user: AuthUser | null;
	code: string | undefined;
	/** The raw `installation_id` query param. */
	installation_id: string | undefined;
	encryption_key: string;
};

export type ClaimOutcome = { installation: GithubInstallation };

const claim_error = (code: ClaimErrorCode, message: string): Result<never, ClaimError> => err({ code, message });

/** GitHub App error → typed claim failure (the token value never enters a message). */
const provider_failure = (code: ClaimErrorCode, error: GitHubAppError): Result<never, ClaimError> =>
	claim_error(code, `${error.kind}: ${error.message}`);

/**
 * Runs the AD-3 verification and, on success, claims the installation for
 * the session user. Idempotent: a re-claim by the same user is a no-op
 * success; a claim by anyone else on a claimed row is 409-shaped
 * `installation_already_claimed`.
 */
export const verify_and_claim = async (
	db: Database,
	provider: GitHubAppProvider,
	input: ClaimInput,
): Promise<Result<ClaimOutcome, ClaimError>> => {
	if (input.session_user === null) return claim_error("session_mismatch", "the claim callback needs a browser session");
	const session_user: NonNullable<AuthUser> = input.session_user;

	const state = await verify_install_state(input.encryption_key, input.state, {
		nonce: input.nonce_cookie,
		now_ms: Date.now(),
	});
	if (!state.ok) return claim_error("invalid_state", `state rejected: ${state.error.kind}`);
	if (state.value.user_id !== session_user.id)
		return claim_error("session_mismatch", "the state was issued to a different devpad user");

	if (input.code === undefined || input.code.length === 0)
		return claim_error("token_exchange_failed", "GitHub did not return an authorization code");

	// The user-to-server token exists ONLY inside this function — every
	// verification call below runs through `verify_claim_tail`, and the
	// token is revoked (best effort) on EVERY exit, success or failure.
	const exchanged = await provider.user_token_from_code(input.code);
	if (!exchanged.ok) return provider_failure("token_exchange_failed", exchanged.error);
	const token = exchanged.value;

	const verified = await verify_claim_tail(db, provider, {
		session_user,
		token,
		installation_id: input.installation_id,
	});
	await revoke_user_token(provider, token);
	return verified;
};

/** L2 — the token is revoked right after verification, best effort: a
 * failure is logged WITHOUT the token value and never fails the claim. */
const revoke_user_token = async (provider: GitHubAppProvider, token: string): Promise<void> => {
	const revoked = await provider.user_token_revoke(token);
	if (!revoked.ok) {
		log.warn("user token revoke failed (best effort — token value never logged)", {
			kind: revoked.error.kind,
			status: "status" in revoked.error ? revoked.error.status : undefined,
		});
	}
};

type VerifyClaimTailInput = {
	session_user: NonNullable<AuthUser>;
	token: string;
	installation_id: string | undefined;
};

/** The post-token verification: identity, installation accessibility,
 * org-admin (role AND active state — a pending invite is NOT admin, L1),
 * the row upsert, the guarded claim and the tenant-aware repo re-bind. */
const verify_claim_tail = async (
	db: Database,
	provider: GitHubAppProvider,
	input: VerifyClaimTailInput,
): Promise<Result<ClaimOutcome, ClaimError>> => {
	const session_user = input.session_user;

	const github_user = await provider.user(input.token);
	if (!github_user.ok) return provider_failure("provider_failed", github_user.error);
	if (github_user.value.id !== session_user.github_id)
		return claim_error("github_identity_mismatch", "the GitHub identity does not match this devpad account");

	const accessible = await provider.user_installations(input.token);
	if (!accessible.ok) return provider_failure("provider_failed", accessible.error);
	const installation_id = Number(input.installation_id);
	if (
		input.installation_id === undefined ||
		!Number.isInteger(installation_id) ||
		installation_id <= 0 ||
		!accessible.value.some((installation) => installation.id === installation_id)
	) {
		return claim_error("installation_not_accessible", "the installation is not accessible to this GitHub user");
	}

	// Fresh facts straight from GitHub — the `installation.created` webhook
	// may not have arrived yet, or the unclaimed row may already have been
	// purged (7-day TTL): the row is upserted from these facts either way.
	const facts = await provider.installation_get(String(installation_id));
	if (!facts.ok) return provider_failure("provider_failed", facts.error);
	const installation = facts.value;
	if (installation.account === null) return claim_error("provider_failed", "the installation has no account on record");

	const account_type = GITHUB_ACCOUNT_TYPES.find((type) => type === installation.account?.type);
	if (account_type === undefined) return claim_error("provider_failed", "unsupported account type");
	let is_org = false;
	if (account_type === "User") {
		if (installation.account.id !== session_user.github_id)
			return claim_error("github_identity_mismatch", "the installation account does not match this GitHub user");
	} else {
		is_org = true;
		const membership = await provider.org_membership(input.token, installation.account.login);
		// L1 — `role === "admin" && state === "active"`; a PENDING invite is
		// rejected exactly like a non-admin.
		if (!membership.ok || membership.value.role !== "admin" || membership.value.state !== "active")
			return claim_error("not_org_admin", "claiming an organization installation needs the active org admin role");
	}

	// Token checks are done — the row work below never needs it again.
	const repository_selection = GITHUB_REPOSITORY_SELECTIONS.find(
		(selection) => selection === installation.repository_selection,
	);
	const row = await upsert_installation_row(db, {
		id: installation.id,
		account_id: installation.account.id,
		account_login: installation.account.login,
		account_type,
		repository_selection: repository_selection ?? "selected",
		permissions: installation.permissions,
	});

	if (row.user_id !== null && row.user_id !== session_user.id)
		return claim_error(
			"installation_already_claimed",
			`installation ${String(row.installation_id)} is already claimed`,
		);
	if (row.user_id === null) {
		const claimed = await guarded_claim(db, row.installation_id, session_user.id);
		if (!claimed.ok) return claimed;
	}
	// AD-23 — record the claimant's GitHub login (from `GET /user`) and, for
	// organizations, stamp the membership check: the claim IS a verification,
	// so the 24h re-check starts from here.
	const now_iso = new Date().toISOString();
	await db
		.update(github_installation)
		.set({
			claimed_login: github_user.value.login,
			...(is_org ? { membership_checked_at: now_iso } : {}),
		})
		.where(eq(github_installation.installation_id, row.installation_id));

	await seed_claim_repos(db, provider, row, session_user.id);
	const refreshed = await select_installation(db, row.installation_id);
	return refreshed === null
		? claim_error("provider_failed", "the claimed installation row disappeared")
		: ok({ installation: refreshed });
};

/**
 * The claim write is ONE guarded UPDATE: `user_id IS NULL → me`. Losing the
 * race re-reads the row — a concurrent same-user claim is success, anyone
 * else's is the typed 409.
 */
const guarded_claim = async (
	db: Database,
	installation_id: number,
	user_id: string,
): Promise<Result<null, ClaimError>> => {
	const updated = await db
		.update(github_installation)
		.set({ user_id, claimed_at: new Date().toISOString() })
		.where(and(eq(github_installation.installation_id, installation_id), isNull(github_installation.user_id)))
		.returning({ installation_id: github_installation.installation_id });
	if (updated.length > 0) return ok(null);

	const rows = await db
		.select({ user_id: github_installation.user_id })
		.from(github_installation)
		.where(eq(github_installation.installation_id, installation_id));
	if (rows[0]?.user_id === user_id) return ok(null);
	return claim_error("installation_already_claimed", `installation ${String(installation_id)} is already claimed`);
};

const select_installation = async (db: Database, installation_id: number): Promise<GithubInstallation | null> => {
	const rows = await db
		.select()
		.from(github_installation)
		.where(eq(github_installation.installation_id, installation_id));
	return rows[0] ?? null;
};

/**
 * Seeds/re-binds `github_repo_sync` from the provider's repo listing (the
 * claim-time paging — an unclaimed `all` installation never pages upstream,
 * only a claim does). EVERY repo is re-bound through `bind_repo_sync` (the
 * ONE sync-row upsert), and a pre-existing `project_id` is kept ONLY when
 * `tenant_project` accepts it for the NEW claimant (H3): a mapping left by
 * a previous owner never survives the claim.
 */
const seed_claim_repos = async (
	db: Database,
	provider: GitHubAppProvider,
	row: GithubInstallation,
	user_id: string,
): Promise<void> => {
	const repos = await provider.installation_repos(String(row.installation_id));
	if (!repos.ok) {
		log.warn("claim repo seed skipped — provider failed", {
			installation_id: row.installation_id,
			kind: repos.error.kind,
		});
		return;
	}
	const tenant_input = { installation_id: row.installation_id, user_id };
	for (const repo of repos.value) {
		const existing_rows = await db
			.select({ project_id: github_repo_sync.project_id })
			.from(github_repo_sync)
			.where(eq(github_repo_sync.repo_id, repo.id));
		const existing_project_id = existing_rows.length === 0 ? null : existing_rows[0].project_id;
		const tenant = existing_project_id === null ? null : await tenant_project(db, tenant_input, existing_project_id);
		await bind_repo_sync(db, {
			repo_id: repo.id,
			repo: repo.full_name,
			installation_id: row.installation_id,
			private: repo.private ?? null,
			project_id: tenant === null ? null : tenant.id,
		});
	}
};

/* ─── Route helpers ─────────────────────────────────────────────── */

export const install_url = (slug: string, state: string): string =>
	`https://github.com/apps/${slug}/installations/new?state=${state}`;

export const account_url = (frontend_url: string, params: Record<string, string>): string => {
	const base = `${frontend_url.replace(/\/+$/, "")}/account`;
	const query = new URLSearchParams(params).toString();
	return query.length > 0 ? `${base}?${query}` : base;
};
