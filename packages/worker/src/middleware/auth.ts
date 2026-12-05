import {
	createBlankSessionCookie,
	createSessionCookie,
	getSessionCookieName,
	keys,
	validateSession,
} from "@devpad/core/auth";
import type { Context } from "hono";
import { getCookie } from "hono/cookie";
import { createMiddleware } from "hono/factory";
import type { AppContext } from "../bindings.js";
import { CHECK_SESSION_SCOPE } from "@devpad/schema/contracts";
import {
	cached_introspect,
	rpc_session_introspector,
	type SessionIntrospector,
	unavailable_session_introspector,
} from "../lib/session-introspector.js";
import { cookieConfig } from "../utils/cookies.js";
import { resolve_check_principal } from "./check-principal.js";

const setNullAuth = (c: Context<AppContext>) => {
	c.set("user", null);
	c.set("session", null);
	c.set("auth_channel", "user");
	c.set("api_key_scope", null);
	c.set("api_key_project_id", null);
	c.set("project_scope", new Set());
};

export type AuthMiddlewareOptions = {
	/**
	 * Injected by `createApi` for the bun dev/test path (`dev.ts`), which has
	 * no real `c.env`. Undefined in the real Workers runtime, where the
	 * `PIPELINES_SESSIONS` binding is resolved per request instead.
	 */
	session_introspector?: SessionIntrospector;
};

/**
 * phase 3 (task 3.4a) — auth precedence: `Authorization: Bearer` (API key,
 * api channel) → `Authorization: Session` (orchestrator CI session, check
 * channel) → session cookie (user channel). A Session request is
 * fail-closed: an expired / wrong-scope / unintrospectable token answers
 * 401 directly and NEVER falls through to cookie auth — the scheme is an
 * explicit check-identity attempt, not an ambient credential.
 */
export const createAuthMiddleware = (options?: AuthMiddlewareOptions) =>
	createMiddleware<AppContext>(async (c, next) => {
		const db = c.get("db");
		const config = c.get("config");

		const auth_header = c.req.header("Authorization");
		if (auth_header?.startsWith("Bearer ")) {
			const token = auth_header.slice(7);

			const key_result = await keys.getUserAndScopeByApiKey(db, token);
			if (key_result.ok && key_result.value.user.github_id !== null && key_result.value.user.name !== null) {
				c.set("user", {
					id: key_result.value.user.id,
					github_id: key_result.value.user.github_id,
					name: key_result.value.user.name,
					task_view: key_result.value.user.task_view,
				});
				c.set("session", null);
				c.set("auth_channel", "api");
				c.set("api_key_scope", key_result.value.scope);
				c.set("api_key_project_id", key_result.value.project_id);
				c.set("project_scope", new Set());
				return next();
			}
		}

		if (auth_header?.startsWith("Session ")) {
			const token = auth_header.slice("Session ".length);
			const introspector =
				options?.session_introspector ??
				(c.env.PIPELINES_SESSIONS
					? rpc_session_introspector(c.env.PIPELINES_SESSIONS)
					: unavailable_session_introspector);
			const result = await cached_introspect(introspector, token);
			if (!result.active) {
				c.get("log")?.warning("check_session_rejected", { path: c.req.path, reason: result.reason });
				return c.json(
					{
						error:
							result.reason === "introspector_unavailable" ? "check_principal_unavailable" : "check_principal_denied",
					},
					401,
				);
			}
			if (!result.scope.includes(CHECK_SESSION_SCOPE)) {
				c.get("log")?.warning("check_session_rejected", { path: c.req.path, reason: "missing_check_read_scope" });
				return c.json({ error: "check_principal_denied" }, 401);
			}
			const principal = await resolve_check_principal(db, config.environment);
			if (!principal) {
				c.get("log")?.warning("check_session_rejected", {
					path: c.req.path,
					reason: "no_allowlisted_projects",
					environment: config.environment,
				});
				return c.json({ error: "check_principal_no_projects" }, 401);
			}
			c.set("user", principal.user);
			c.set("session", null);
			c.set("auth_channel", "check");
			c.set("api_key_scope", null);
			c.set("api_key_project_id", null);
			c.set("project_scope", principal.project_scope);
			return next();
		}

		const session_id = getCookie(c, getSessionCookieName());
		if (session_id) {
			const session_result = await validateSession(db, session_id);
			const session_user = session_result.ok ? session_result.value.user : null;
			const session_data = session_result.ok ? session_result.value.session : null;
			if (session_user && session_data && session_user.github_id !== null && session_user.name !== null) {
				c.set("user", {
					id: session_user.id,
					github_id: session_user.github_id,
					name: session_user.name,
					task_view: session_user.task_view,
				});
				c.set("session", session_data);
				c.set("auth_channel", "user");
				c.set("api_key_scope", null);
				c.set("api_key_project_id", null);
				c.set("project_scope", new Set());

				if (session_data.fresh) {
					c.header("Set-Cookie", createSessionCookie(session_data.id, cookieConfig(config.environment)));
				}
				return next();
			}
			// Falls through here both when the session lookup failed AND when it
			// succeeded but the user record is missing github_id/name (a data
			// integrity gap) — either way we treat it as unauthenticated rather
			// than asserting past nullable DB columns.
			c.header("Set-Cookie", createBlankSessionCookie(cookieConfig(config.environment)));
		}

		c.get("log")?.warning("auth_failed", { path: c.req.path, has_session: Boolean(c.req.header("cookie")) });

		setNullAuth(c);
		return next();
	});

export const requireAuth = createMiddleware<AppContext>(async (c, next) => {
	const user = c.get("user");
	if (!user) return c.json({ error: "Unauthorized" }, 401);
	return next();
});
