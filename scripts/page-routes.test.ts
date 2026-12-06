/**
 * Tests for the page-route derivation (phase 3, task 3.7).
 *
 * Fixtures mirror the REAL `apps/main/src/pages/**` shape (paths + a
 * redirect frontmatter marker), so a pages-tree change that alters the
 * derivation shows up here before a deployed `check` run surprises it.
 */
import { describe, expect, test } from "bun:test";
import {
	discover_page_routes,
	fill_template,
	render_path,
	render_templates,
	type DiscoveredRoutes,
	type RouteFile,
} from "./page-routes";

const file = (path: string, content = ""): RouteFile => ({ path, content });

const redirects = `---
return Astro.redirect("/somewhere");
---`;

const templates_of = (paths: readonly string[]): DiscoveredRoutes => {
	const result = discover_page_routes(paths.map((path) => file(path)));
	if (!result.ok) throw new Error(`unexpected discovery error: ${result.error.message}`);
	return result.value;
};

describe("discover_page_routes", () => {
	test("derives project routes, collapsing index.astro to the directory", () => {
		const result = templates_of([
			"index.astro",
			"project/[project_id]/index.astro",
			"project/[project_id]/pulse.astro",
		]);
		expect(result.routes.map((route) => route.template).toSorted()).toStrictEqual([
			"/",
			"/project/:project",
			"/project/:project/pulse",
		]);
		expect(result.routes.every((route) => !route.expected_redirect)).toBe(true);
	});

	test("marks [project_id] routes as project kind", () => {
		const result = templates_of(["project/[project_id]/work.astro", "docs.astro"]);
		expect(result.routes.find((route) => route.template === "/project/:project/work")?.kind).toBe("project");
		expect(result.routes.find((route) => route.template === "/docs")?.kind).toBe("static");
	});

	test("detects Astro.redirect frontmatter as expected_redirect", () => {
		const result = discover_page_routes([
			file("project/[project_id]/overview.astro", redirects),
			file("project/[project_id]/pulse.astro"),
		]);
		if (!result.ok) throw new Error(`unexpected discovery error: ${result.error.message}`);
		expect(
			result.value.routes.find((route) => route.template === "/project/:project/overview")?.expected_redirect,
		).toBe(true);
		expect(result.value.routes.find((route) => route.template === "/project/:project/pulse")?.expected_redirect).toBe(
			false,
		);
	});

	test("skips routes needing unknown params with a reason", () => {
		const result = discover_page_routes([
			file("project/[project_id]/milestone/[milestone_id].astro"),
			file("project/[project_id]/pipeline/runs/[run_id].astro"),
			file("project/[project_id]/pulse.astro"),
		]);
		if (!result.ok) throw new Error(`unexpected discovery error: ${result.error.message}`);
		expect(result.value.routes.map((route) => route.template)).toStrictEqual(["/project/:project/pulse"]);
		expect(result.value.skipped).toHaveLength(2);
		expect(result.value.skipped.every((skip) => skip.reason.includes("unknown param"))).toBe(true);
	});

	test("renders the explicit STATIC_RENDER list and skips the rest with reasons", () => {
		const result = templates_of([
			"index.astro",
			"docs.astro",
			"401.astro",
			"404.astro",
			"project/index.astro",
			"account.astro",
			"todo/new.astro",
			"project/create.astro",
			"history.astro",
		]);
		expect(result.routes.map((route) => route.template).toSorted()).toStrictEqual([
			"/",
			"/401",
			"/404",
			"/docs",
			"/project",
		]);
		const skip_reasons = result.skipped.map((skip) => `${skip.template}: ${skip.reason}`).join("\n");
		expect(skip_reasons).toContain("/account");
		expect(skip_reasons).toContain("/todo/new");
		expect(skip_reasons).toContain("/project/create");
		expect(skip_reasons).toContain("/history");
	});

	test("skips project pages that read outside the check principal's allowlist", () => {
		const result = templates_of([
			"project/[project_id]/pulse.astro",
			"project/[project_id]/history.astro",
			"project/[project_id]/settings.astro",
			"project/[project_id]/tasks/create.astro",
			"project/[project_id]/tasks/update.astro",
		]);
		expect(result.routes.map((route) => route.template)).toStrictEqual(["/project/:project/pulse"]);
		expect(result.skipped.map((skip) => skip.template)).toStrictEqual([
			"/project/:project/history",
			"/project/:project/settings",
			"/project/:project/tasks/create",
			"/project/:project/tasks/update",
		]);
	});

	test("fails on an empty file set and on a zero-renderable outcome", () => {
		expect(discover_page_routes([]).ok).toBe(false);
		const all_skipped = discover_page_routes([file("account.astro"), file("todo/new.astro")]);
		expect(all_skipped.ok).toBe(false);
		if (!all_skipped.ok) expect(all_skipped.error.kind).toBe("zero_routes");
	});
});

describe("render_path", () => {
	test("substitutes :project", () => {
		const result = templates_of(["project/[project_id]/pulse.astro"]);
		expect(result.routes).toHaveLength(1);
		expect(render_path(result.routes[0], "devpad")).toBe("/project/devpad/pulse");
		expect(render_path(result.routes[0], "chamber")).toBe("/project/chamber/pulse");
	});
});

describe("render_templates (render crawl, 4.4)", () => {
	test("keeps every [param] as :param and records it", () => {
		const result = render_templates("main", [
			file("./project/[project_id]/pipeline/runs/[run_id].astro"),
			file("./todo/[todo_id]/index.astro"),
			file("./index.astro", redirects),
		]);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.map((t) => [t.template, t.params, t.expected_redirect])).toEqual([
			["/", [], true],
			["/project/:project_id/pipeline/runs/:run_id", ["project_id", "run_id"], false],
			["/todo/:todo_id", ["todo_id"], false],
		]);
		expect(result.value.every((t) => t.app === "main")).toBe(true);
	});

	test("fails on an empty file set and on a catch-all segment", () => {
		const empty = render_templates("blog", []);
		expect(empty.ok ? null : empty.error.kind).toBe("empty_input");
		const spread = render_templates("blog", [file("./posts/[...rest].astro")]);
		expect(spread.ok ? null : spread.error.kind).toBe("bad_path");
	});

	test("fill_template substitutes and reports unfilled params", () => {
		expect(fill_template("/posts/:slug", { slug: "hello world" })).toEqual({ ok: true, value: "/posts/hello%20world" });
		const missing = fill_template("/project/:project_id/milestone/:milestone_id", { project_id: "p" });
		expect(missing.ok ? null : missing.error).toEqual(["milestone_id"]);
	});
});
