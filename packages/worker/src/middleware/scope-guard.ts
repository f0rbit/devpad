import type { Context } from "hono";
import type { AppContext } from "../bindings.js";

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
