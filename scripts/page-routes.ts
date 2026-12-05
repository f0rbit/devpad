/**
 * @module scripts/page-routes
 *
 * Phase 3 (task 3.7): derive the main-app's renderable page routes from
 * `apps/main/src/pages/**`. Pure over injected file paths + contents so
 * it is unit-testable without a filesystem; the CLI shell in `check.ts`
 * globs and reads the files.
 *
 * Disposition rules (every rule is explicit, never a silent drop):
 * - `index.astro` collapses to the directory path (root `index.astro` → `/`).
 * - `[project_id]` becomes `:project` — the check verb substitutes each
 *   allowlisted project name.
 * - any OTHER `[param]` marks the route skipped: the check verb has no
 *   value for it (`[milestone_id]`, `[run_id]`, …).
 * - frontmatter containing `Astro.redirect` marks the route
 *   `expected_redirect` (fetch follows it; the assertion accepts 3xx).
 * - project routes (template containing `:project`) are always rendered.
 * - static routes need an explicit disposition: `STATIC_RENDER` lists the
 *   pages the check principal can actually render (its route allowlist in
 *   `packages/worker/src/middleware/check-principal.ts` covers project
 *   reads only), `STATIC_SKIP` names the auth surfaces whose SSR reads
 *   would fail under the check principal, and anything UNCLASSIFIED is
 *   skipped loudly so a new page forces a conscious decision.
 */
import { err, ok, type Result } from "@f0rbit/corpus";

export type PageRouteKind = "project" | "static";

export type PageRoute = {
	template: string;
	kind: PageRouteKind;
	expected_redirect: boolean;
};

export type SkippedRoute = { template: string; reason: string };

export type DiscoveredRoutes = {
	routes: PageRoute[];
	skipped: SkippedRoute[];
};

export type RouteFile = { path: string; content: string };

export type DiscoveryError = { kind: "empty_input" | "zero_routes" | "bad_path"; message: string };

/** Static pages the check verb renders as-is (no `:project` substitution). */
export const STATIC_RENDER: readonly string[] = ["/", "/401", "/404", "/docs", "/project"];

/** Static pages deliberately NOT rendered by the check verb, with why. */
export const STATIC_SKIP: readonly { prefix: string; reason: string }[] = [
	{
		prefix: "/account",
		reason: "SSR reads API keys + user history, outside the check principal's route allowlist",
	},
	{
		prefix: "/project/create",
		reason: "SSR reads the caller's GitHub repos, outside the check principal's route allowlist",
	},
	{
		prefix: "/todo",
		reason: "SSR reads tags + pending reviews, outside the check principal's route allowlist",
	},
];

/** Project pages whose SSR reads fall outside the check principal's route allowlist. */
export const PROJECT_SKIP: readonly { template: string; reason: string }[] = [
	{
		template: "/project/:project/history",
		reason:
			"SSR reads the project action history (GET /projects/:id/history), outside the check principal's route allowlist",
	},
	{
		template: "/project/:project/settings",
		reason: "SSR reads project config, tags and GitHub branches, outside the check principal's route allowlist",
	},
	{
		template: "/project/:project/tasks/create",
		reason: "SSR reads the project map and tags, outside the check principal's route allowlist",
	},
	{
		template: "/project/:project/tasks/update",
		reason:
			"SSR reads scan updates (GET /projects/:id/updates), outside the check principal's route allowlist — the expected denial surfaced as an ERROR-level Workers Logs row on every check run",
	},
];

const renderable_static = (template: string): string | null => {
	if (STATIC_RENDER.includes(template)) return null;
	for (const skip of STATIC_SKIP)
		if (template === skip.prefix || template.startsWith(`${skip.prefix}/`)) return skip.reason;
	return `unclassified static page — add it to STATIC_RENDER or STATIC_SKIP in scripts/page-routes.ts`;
};

const template_of = (file_path: string): Result<string, DiscoveryError> => {
	const without_ext = file_path.replace(/\.astro$/, "");
	const segments = without_ext.split("/").filter((segment) => segment !== "" && segment !== ".");
	const mapped: string[] = [];
	for (const segment of segments) {
		if (segment === "index") continue;
		if (segment === "[project_id]") {
			mapped.push(":project");
			continue;
		}
		if (segment.startsWith("[") && segment.endsWith("]"))
			return err({
				kind: "bad_path",
				message: `${file_path}: route needs unknown param ${segment} — no value the check verb can supply`,
			});
		mapped.push(segment);
	}
	return ok(`/${mapped.join("/")}`.replace(/\/+$/, "") || "/");
};

const is_redirect_page = (content: string): boolean => content.includes("Astro.redirect");

/**
 * Derive the route list. Fails on an empty file set (a glob that matched
 * nothing means the pages root moved — never render zero routes) and on
 * a zero-renderable outcome (the check verb must not pass vacuously).
 */
export const discover_page_routes = (files: readonly RouteFile[]): Result<DiscoveredRoutes, DiscoveryError> => {
	if (files.length === 0)
		return err({
			kind: "empty_input",
			message: "no .astro page files were discovered under apps/main/src/pages — did the pages root move?",
		});

	const routes: PageRoute[] = [];
	const skipped: SkippedRoute[] = [];
	for (const file of files) {
		const template = template_of(file.path);
		if (!template.ok) {
			skipped.push({ template: file.path, reason: template.error.message });
			continue;
		}
		const project_skip = PROJECT_SKIP.find((entry) => entry.template === template.value);
		if (project_skip) {
			skipped.push({ template: template.value, reason: project_skip.reason });
			continue;
		}
		if (template.value.includes(":project")) {
			routes.push({
				template: template.value,
				kind: "project",
				expected_redirect: is_redirect_page(file.content),
			});
			continue;
		}
		const reason = renderable_static(template.value);
		if (reason === null)
			routes.push({
				template: template.value,
				kind: "static",
				expected_redirect: is_redirect_page(file.content),
			});
		else skipped.push({ template: template.value, reason });
	}

	if (routes.length === 0)
		return err({
			kind: "zero_routes",
			message: `all ${String(files.length)} discovered pages were skipped — the check verb would pass vacuously`,
		});

	return ok({
		routes: routes.toSorted((a, b) => (a.template < b.template ? -1 : a.template > b.template ? 1 : 0)),
		skipped: skipped.toSorted((a, b) => (a.template < b.template ? -1 : 1)),
	});
};

/** Substitute `:project` with a concrete project name for one render. */
export const render_path = (route: PageRoute, project_name: string): string =>
	route.template.replaceAll(":project", project_name);
