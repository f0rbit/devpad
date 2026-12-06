/**
 * @module worker/middleware/check-principal
 *
 * phase 3 (task 3.4a) — enforcement for the read-only `check` principal
 * (CI's `check` verb), deny by default. A `check` request is a GET/HEAD on
 * an explicitly allowlisted route; everything else is a 403. The
 * principal's project allowlist (`project_scope`) is RESOLVED here against
 * the local D1 (owner + ids) — route-level enforcement of that scope is
 * task 3.4b.
 *
 * The principal is never a human actor: `auth_channel` is `"check"`, which
 * every human-only route (pipelines approve / grant decisions / redispatch)
 * already rejects.
 */
import type { AuthUser } from "@devpad/schema/bindings";
import type { Database } from "@devpad/schema/database/types";
import { project as project_table, user as user_table } from "@devpad/schema";
import { and, eq, inArray, ne } from "drizzle-orm";
import { createMiddleware } from "hono/factory";
import type { AppContext } from "../bindings.js";
import { check_media_profile_allowlist, check_project_allowlist } from "../env-schema.js";

/** Test/dev convenience: the canonical devpad project is the only allowlisted name outside production/preview. */
const DEV_TEST_PROJECTS: readonly string[] = ["devpad"];

/** Test/dev convenience: mirrors production's single media profile. */
const DEV_TEST_MEDIA_PROFILES: readonly string[] = ["public-timeline"];

export const check_project_names = (environment: string): readonly string[] => {
	if (environment === "production") return check_project_allowlist.production;
	if (environment === "preview") return check_project_allowlist.preview;
	if (environment === "test" || environment === "development") return DEV_TEST_PROJECTS;
	return [];
};

export const check_media_profile_slugs = (environment: string): readonly string[] => {
	if (environment === "production") return check_media_profile_allowlist.production;
	if (environment === "preview") return check_media_profile_allowlist.preview;
	if (environment === "test" || environment === "development") return DEV_TEST_MEDIA_PROFILES;
	return [];
};

export type CheckPrincipal = {
	/**
	 * The allowlisted projects' owner, resolved from the LOCAL D1 so
	 * preview's own D1 (different user ids) still resolves. `auth_channel`
	 * stays `"check"` — this user id can never act as a human, it only
	 * satisfies the read routes' ownership checks on behalf of the check
	 * verb.
	 */
	user: AuthUser;
	project_scope: ReadonlySet<string>;
};

export const resolve_check_principal = async (db: Database, environment: string): Promise<CheckPrincipal | null> => {
	const names = check_project_names(environment);
	if (names.length === 0) return null;

	const rows = await db
		.select({ id: project_table.id, project_id: project_table.project_id, owner_id: project_table.owner_id })
		.from(project_table)
		.where(
			and(
				inArray(project_table.project_id, [...names]),
				// the API's project delete flips `visibility` to DELETED (the row's
				// `deleted` flag is the entity-level one) — both mean "gone".
				eq(project_table.deleted, false),
				ne(project_table.visibility, "DELETED"),
			),
		);

	// Fail closed on ambiguity: two live rows sharing an allowlisted name
	// (e.g. different owners) have no safe deterministic choice, so the
	// principal is denied rather than silently scoped to either.
	const counts = rows.reduce(
		(acc, row) => acc.set(row.project_id, (acc.get(row.project_id) ?? 0) + 1),
		new Map<string, number>(),
	);
	if ([...counts.values()].some((count) => count > 1)) return null;

	const by_name = new Map(rows.map((row) => [row.project_id, row]));
	const resolved = names.flatMap((name) => {
		const row = by_name.get(name);
		return row ? [row] : [];
	});
	const first = resolved.at(0);
	if (!first) return null;

	const owners = await db.select().from(user_table).where(eq(user_table.id, first.owner_id));
	const owner = owners.at(0);
	if (!owner || owner.github_id === null || owner.name === null) return null;

	return {
		user: { id: owner.id, github_id: owner.github_id, name: owner.name, task_view: owner.task_view },
		project_scope: new Set(resolved.map((row) => row.id)),
	};
};

/* ─── Route allowlist (deny by default) ──────────────────────────── */

/**
 * The GET routes the `check` verb's SSR page renders and read calls hit,
 * derived from `apps/main/src/pages/project/**`. Anything else — keys,
 * hooks, admin, github, signoffs, grant lists, user/me, every write — is
 * denied. Project names/ids in the URLs are still enforced by each route's
 * own ownership check plus the generalised scope guard in 3.4b.
 */
const CHECK_ROUTE_PATTERNS: readonly string[] = [
	// project reads: list / ?id= / ?name= all under GET /projects
	"/api/v1/projects",
	// canvas home + outline work page
	"/api/v1/projects/:id/graph",
	"/api/v1/projects/:id/view-state",
	// pulse summary (the one SSR pulse read; unconfigured pulse degrades 503)
	"/api/v1/pulse/summary/:project_id",
	// work list + graph/tree reads
	"/api/v1/tasks",
	"/api/v1/tasks/:id/tree",
	"/api/v1/tasks/:id/ancestors",
	// docs tab + DocViewer
	"/api/v1/docs",
	"/api/v1/docs/:id",
	"/api/v1/docs/:id/versions",
	"/api/v1/docs/:id/render",
	// pipelines dashboard (keyed by project, reads local D1)
	"/api/v1/pipelines/dashboard",
	// pipelines proxy reads — note the proxy mounts at the v1 root
	// (`/api/v1/runs`, `/api/v1/packages`), NOT under /api/v1/pipelines
	"/api/v1/runs",
	"/api/v1/runs/:id",
	"/api/v1/runs/:id/events",
	"/api/v1/runs/:id/dispatches",
	"/api/v1/packages",
	"/api/v1/packages/:id",
];

const escape_segment = (segment: string): string =>
	segment.startsWith(":") ? "[^/]+" : segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const CHECK_ROUTE_ALLOWLIST: readonly RegExp[] = CHECK_ROUTE_PATTERNS.map((pattern) => {
	const source = pattern.split("/").map(escape_segment).join("/");
	return new RegExp(`^${source}/?$`);
});

export const is_check_route_allowed = (path: string): boolean =>
	CHECK_ROUTE_ALLOWLIST.some((regex) => regex.test(path));

/* ─── Media (one allowlisted profile timeline, nothing else) ─────── */

const MEDIA_PROFILE_TIMELINE = /^\/api\/v1\/profiles\/([^/]+)\/timeline\/?$/;
const MEDIA_ROUTE = /^\/api\/(?:v1\/(?:profiles|connections|credentials|timeline)|auth\/platforms)(?:\/|$)/;

export type CheckMediaDecision = "allow" | "not_found" | "not_media";

/**
 * The check principal reads exactly the allowlisted media profiles'
 * timelines. Any other slug, and every other media route, is a 404 — a
 * profile's existence is never leaked to the check verb.
 */
export const check_media_decision = (path: string, environment: string): CheckMediaDecision => {
	const timeline = MEDIA_PROFILE_TIMELINE.exec(path);
	const slug = timeline?.[1];
	if (slug !== undefined) return check_media_profile_slugs(environment).includes(slug) ? "allow" : "not_found";
	return MEDIA_ROUTE.test(path) ? "not_found" : "not_media";
};

/* ─── Middleware ─────────────────────────────────────────────────── */

/**
 * Runs right after `createAuthMiddleware`, which is what sets
 * `auth_channel: "check"` for `Authorization: Session <token>` requests.
 * Every other channel passes through untouched.
 */
export const checkPrincipalMiddleware = createMiddleware<AppContext>(async (c, next) => {
	if (c.get("auth_channel") !== "check") return next();

	if (c.req.method !== "GET" && c.req.method !== "HEAD") {
		c.get("log")?.warning("check_principal_read_only", { path: c.req.path, method: c.req.method });
		return c.json({ error: "check_principal_read_only" }, 403);
	}
	const media = check_media_decision(c.req.path, c.get("config").environment);
	if (media === "allow") return next();
	if (media === "not_found") {
		c.get("log")?.warning("check_principal_media_denied", { path: c.req.path });
		return c.json({ error: "not_found" }, 404);
	}
	if (!is_check_route_allowed(c.req.path)) {
		c.get("log")?.warning("check_principal_route_denied", { path: c.req.path, method: c.req.method });
		return c.json({ error: "check_principal_route_denied" }, 403);
	}
	return next();
});
