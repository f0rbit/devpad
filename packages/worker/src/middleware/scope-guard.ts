import type { Context } from "hono";
import type { AppContext, AuthChannel } from "../bindings.js";

/**
 * phase 3 (task 3.4b-1) — the shared least-privilege project scope.
 *
 * `null` means unrestricted: cookie auth and legacy (null-scope) API keys
 * behave exactly as before any scope guard existed. A non-null scope is the
 * exact set of project ids (uuid) the principal may touch — the check
 * principal's resolved allowlist, or a project-scoped API key's single
 * project.
 */
export type ProjectScope = ReadonlySet<string> | null;

/** Fail-closed stand-in for a check request whose scope was never set. */
const EMPTY_SCOPE: ReadonlySet<string> = new Set();

/**
 * The request's effective project scope: the check principal's allowlisted
 * project ids, a project-scoped API key's single project, or `null` for
 * every other channel (unrestricted).
 */
export const project_scope_of = (c: Context<AppContext>): ProjectScope => {
	if (c.get("auth_channel") === "check") return c.get("project_scope") ?? EMPTY_SCOPE;
	const scoped_project_id = c.get("api_key_project_id");
	if (scoped_project_id) return new Set([scoped_project_id]);
	return null;
};

/**
 * `null` scope → never denied. A non-null scope denies a null/undefined
 * resource project (fail closed) and every project id outside the set.
 */
export const is_project_scope_denied = (scope: ProjectScope, project_id: string | null | undefined): boolean => {
	if (!scope) return false;
	if (project_id == null) return true;
	return !scope.has(project_id);
};

/** Keep only the items whose project id is inside the scope; `null` scope keeps everything. */
export const filter_to_scope = <T>(
	scope: ProjectScope,
	items: readonly T[],
	project_id_of: (item: T) => string | null | undefined,
): T[] => {
	if (!scope) return [...items];
	return items.filter((item) => {
		const project_id = project_id_of(item);
		return project_id != null && scope.has(project_id);
	});
};

export function projectScopeDeniedResponse(c: Context<AppContext>) {
	return c.json({ error: "Forbidden: API key is scoped to a different project" }, 403);
}

/* ─── API-key scope guard (devpad-inbox task 6.4, AD-24) ─────────── */

/** The `api_keys.scope` enum (packages/schema/src/database/schema.ts). */
export type ApiKeyScope = "devpad" | "blog" | "media" | "pulse" | "all";

export type KeyScopeDenial = "scope" | "project_scoped";

export type KeyScopeOptions = {
	/** `"deny"` additionally rejects a project-scoped key outright (account-level data). */
	project_scoped?: "deny";
};

/**
 * AD-24's pure rule for the `/github/*`, `/issues/*` and `/inbox/*` route
 * families. Only the API-key channel is constrained: its scope must be one
 * of `allowed`, and — with `project_scoped: "deny"` — a project-scoped key
 * is denied outright (installation data is account-level, never
 * project-scoped). Cookie sessions pass (`api_key_scope` is `null` there)
 * and the check principal is untouched: it is a GET-allowlisted principal
 * whose own middleware already 403s these routes before this runs.
 */
export const key_scope_denial = (
	channel: AuthChannel,
	scope: string | null,
	project_id: string | null,
	allowed: readonly ApiKeyScope[],
	opts: KeyScopeOptions = {},
): KeyScopeDenial | null => {
	if (channel !== "api") return null;
	if (opts.project_scoped === "deny" && project_id !== null) return "project_scoped";
	if (scope === null || !(allowed as readonly string[]).includes(scope)) return "scope";
	return null;
};

/**
 * Route middleware for `require_key_scope(allowed, opts?)` — a 403
 * `insufficient_scope` (with a distinguishing `message`) for a denied API
 * key, untouched pass-through for every other channel.
 */
export const require_key_scope =
	(allowed: readonly ApiKeyScope[], opts: KeyScopeOptions = {}) =>
	async (c: Context<AppContext>, next: () => Promise<void>) => {
		const denial = key_scope_denial(
			c.get("auth_channel"),
			c.get("api_key_scope"),
			c.get("api_key_project_id"),
			allowed,
			opts,
		);
		if (denial === null) return next();

		c.get("log")?.warning("key_scope_denied", { path: c.req.path, reason: denial, allowed: [...allowed] });
		return c.json(
			{
				error: "insufficient_scope",
				message:
					denial === "project_scoped"
						? "Project-scoped API keys cannot access account-level GitHub data"
						: "This API key's scope does not allow this route — create a devpad-scoped key in /account",
			},
			403,
		);
	};
