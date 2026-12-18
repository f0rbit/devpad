import { http_github_app_provider } from "@devpad/core/services/github/app-provider";
import {
	INSTALL_NONCE_COOKIE,
	INSTALL_NONCE_COOKIE_PATH,
	INSTALL_STATE_TTL_SECONDS,
	account_url,
	install_url,
	sign_install_state,
} from "@devpad/core/services/github/install-claim";
import * as install_claim from "@devpad/core/services/github/install-claim";
import * as installations from "@devpad/core/services/github/installations";
import { reconcile_single_repo, rate_recorder } from "@devpad/core/services/github/reconcile";
import { eq } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { github_installation, github_repo_sync } from "@devpad/schema/database/schema";
import type { AppContext } from "../../bindings.js";
import { require_key_scope } from "../../middleware/scope-guard.js";

/**
 * devpad-inbox (task 1.5, AD-3/AD-19) — the GitHub App connect URL, the
 * verified claim callback, and the owner-scoped installation management
 * API. Mounted at `/github` next to the webhook route; the subpaths
 * (`/app`, `/installations`, `/repos`) don't collide.
 *
 * `github_app_provider` is injected by tests (`ApiOptions`); the real
 * runtime builds the HTTP implementation from `config.github_app`.
 *
 * AD-24 (task 6.4): the management reads and `sync` take API keys scoped
 * `devpad` or `all` only, and never a project-scoped key (account-level
 * data); `DELETE /installations/:id` (disconnect) is destructive and
 * human-only — any API key gets 403 `session_required`.
 */

const app = new Hono<AppContext>();

type HonoContext = Context<AppContext>;

const MANAGEMENT_KEY_SCOPES = ["devpad", "all"] as const;
const management_key_scope = require_key_scope(MANAGEMENT_KEY_SCOPES, { project_scoped: "deny" });

/** A live browser session only — API keys and check principals can never connect or be claimed. */
const live_session_user = (c: HonoContext) => {
	const user = c.get("user");
	if (!user || c.get("auth_channel") !== "user" || c.get("session") === null) return null;
	return user;
};

const redirect_account = (c: HonoContext, params: Record<string, string>) =>
	c.redirect(account_url(c.get("config").frontend_url, params));

const error_response = (c: HonoContext, error: { kind: string }): Response =>
	error.kind === "not_found" ? c.json({ error: "not_found" }, 404) : c.json({ error: error.kind }, 500);

/* ─── Connect (`GET /github/app`) ────────────────────────────────── */

app.get("/app", async (c) => {
	const user = live_session_user(c);
	if (!user) return c.json({ error: "session_required" }, 401);

	const github_app = c.get("config").github_app;
	if ("kind" in github_app) return c.json({ configured: false });

	const issued = await sign_install_state(c.get("config").encryption_key, {
		user_id: user.id,
		nonce: crypto.randomUUID(),
	});
	if (!issued.ok) return c.json({ error: "oauth_state_unavailable" }, 500);

	setCookie(c, INSTALL_NONCE_COOKIE, issued.value.nonce, {
		path: INSTALL_NONCE_COOKIE_PATH,
		secure: c.get("config").environment !== "development",
		httpOnly: true,
		sameSite: "Lax",
		maxAge: INSTALL_STATE_TTL_SECONDS,
	});
	return c.json({
		configured: true,
		install_url: install_url(github_app.slug, issued.value.state),
	});
});

/* ─── Claim callback (`GET /github/app/callback`) ────────────────── */

app.get("/app/callback", async (c) => {
	const user = live_session_user(c);
	if (!user) return c.json({ error: "session_required" }, 403);

	const config = c.get("config");
	if ("kind" in config.github_app) return redirect_account(c, { github_error: "not_configured" });

	const provider = c.get("github_app_provider") ?? http_github_app_provider({ credentials: config.github_app });
	const result = await install_claim.verify_and_claim(c.get("db"), provider, {
		state: c.req.query("state"),
		nonce_cookie: getCookie(c, INSTALL_NONCE_COOKIE),
		session_user: user,
		code: c.req.query("code"),
		installation_id: c.req.query("installation_id"),
		encryption_key: config.encryption_key,
	});
	// The nonce cookie is single-use — cleared on every callback outcome, so
	// a replayed state can never pass again in the same browser.
	deleteCookie(c, INSTALL_NONCE_COOKIE, { path: INSTALL_NONCE_COOKIE_PATH });

	return redirect_account(c, result.ok ? { github: "connected" } : { github_error: result.error.code });
});

/* ─── Management API (AD-19) — owner-scoped, foreign/unknown → 404 ── */

app.get("/installations", management_key_scope, async (c) => {
	const user = c.get("user");
	if (!user) return c.json({ error: "Unauthorized" }, 401);

	const result = await installations.list_for_user(c.get("db"), user.id);
	return c.json(
		result.map((entry) => ({
			...entry.installation,
			repo_count: entry.repo_count,
			mapped_count: entry.mapped_count,
			unmapped_count: entry.unmapped_count,
			// task 1.8 (AD-19) — the GitHub settings page, built per account_type.
			manage_url: installations.settings_url(entry.installation),
		})),
	);
});

app.get("/installations/:id/repos", management_key_scope, async (c) => {
	const user = c.get("user");
	if (!user) return c.json({ error: "Unauthorized" }, 401);

	const installation_id = Number(c.req.param("id"));
	const repos = await installations.repos_for_installation(c.get("db"), user.id, installation_id);
	if (!repos.ok) return error_response(c, repos.error);
	return c.json(
		repos.value.map((row) => ({
			repo_id: row.repo_id,
			repo: row.repo,
			project_id: row.project_id,
			open_count: row.open_count,
			mapped: row.project_id !== null,
			last_reconciled_at: row.last_reconciled_at,
			removed_at: row.removed_at,
		})),
	);
});

app.delete("/installations/:id", async (c) => {
	const user = c.get("user");
	if (!user) return c.json({ error: "Unauthorized" }, 401);
	// AD-24 (task 6.4) — disconnect is destructive and human-only: it
	// unclaims the installation and detaches every mirror, so it needs a
	// live browser session. Any API key (and any non-session principal that
	// somehow reaches the handler) is a 403 `session_required`, never an
	// action.
	const session_user = live_session_user(c);
	if (!session_user) return c.json({ error: "session_required" }, 403);

	const installation_id = Number(c.req.param("id"));
	const result = await installations.disconnect(c.get("db"), session_user.id, installation_id);
	if (!result.ok) return error_response(c, result.error);
	return c.json({
		unclaimed: true,
		detached: result.value.detached,
		// The real uninstall happens on GitHub — devpad only detaches its own
		// mirrors. task 1.8: built by the ONE shared helper so org
		// installations get the organizations path, not the user form.
		uninstall_url: installations.settings_url(result.value.installation),
	});
});

app.post("/repos/:repo_id/sync", management_key_scope, async (c) => {
	const user = c.get("user");
	if (!user) return c.json({ error: "Unauthorized" }, 401);

	const repo_id = Number(c.req.param("repo_id"));
	if (!Number.isInteger(repo_id) || repo_id <= 0) return c.json({ error: "invalid_repo_id" }, 400);

	// `reconcile_single_repo` is caller-agnostic — the ownership gate lives
	// here: the repo's installation must be the caller's own, claimed and
	// live installation. Foreign or unknown ids are an indistinguishable 404.
	const db = c.get("db");
	const sync_rows = await db
		.select({ installation_id: github_repo_sync.installation_id })
		.from(github_repo_sync)
		.where(eq(github_repo_sync.repo_id, repo_id));
	if (sync_rows.length === 0) return c.json({ error: "not_found" }, 404);

	const installation_rows = await db
		.select({ user_id: github_installation.user_id, deleted_at: github_installation.deleted_at })
		.from(github_installation)
		.where(eq(github_installation.installation_id, sync_rows[0].installation_id));
	if (installation_rows.length === 0) return c.json({ error: "not_found" }, 404);
	const installation = installation_rows[0];
	if (installation.user_id !== user.id || installation.deleted_at !== null) return c.json({ error: "not_found" }, 404);

	const recorder = rate_recorder(db);
	const config = c.get("config");
	const injected = c.get("github_app_provider");
	const provider =
		injected ??
		("kind" in config.github_app
			? null
			: http_github_app_provider({ credentials: config.github_app, on_rate: recorder.on_rate }));
	if (provider === null) return c.json({ error: "github_app_not_configured" }, 501);
	const result = await reconcile_single_repo(db, provider, repo_id, new Date(), recorder);
	const flushed = await recorder.flush();
	if (!result.ok) return error_response(c, result.error);
	return c.json({ ...result.value, rate_recorded: flushed.ok ? flushed.value.recorded : 0 });
});

export default app;
