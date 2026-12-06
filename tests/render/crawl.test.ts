/**
 * Render crawl over the BUILT unified bundle (verification-hardening 4.4).
 *
 * Boots `dist/_worker.js` (main) and the orchestrator bundle in workerd,
 * seeds the E2E fixture set (`tests/e2e/fixtures/all.ts`) into the main
 * Worker's D1 through `TestDb` and the pipelines fixture into the
 * orchestrator's D1, then server-renders EVERY page of all three Astro apps
 * (`apps/{main,blog,media}/src/pages`, discovered by `scripts/page-routes.ts`)
 * as the seeded E2E user, over a real session cookie.
 *
 * Per page: 200 (or a 3xx for pages that `Astro.redirect`, whose same-origin
 * target is rendered too), a complete document (`</html>`), and no
 * `island-error` / `render-error` testid — the SSR failures a status code
 * alone does not reveal. Context-specific requirements (the approve control
 * on an awaiting-approval run, no degraded banner while the orchestrator is
 * up) ride on the contexts below.
 *
 * Run with `bun run test:render` (builds both bundles first).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ApiClient } from "@devpad/api";
import { project, session } from "@devpad/schema/database/schema";
import { err, ok, type Result } from "@f0rbit/corpus";
import { z } from "zod";
import {
	type AppName,
	fill_template,
	type RenderTemplate,
	render_templates,
	type RouteFile,
} from "../../scripts/page-routes";
import { seed_e2e_fixtures } from "../e2e/fixtures/all";
import { create_github_rest_fake, media_github_account } from "../e2e/fixtures/media-github";
import { E2E_CANVAS_PROJECT_ID } from "../e2e/fixtures/canvas-ids";
import { E2E_CANVAS_P3_PROJECT_ID } from "../e2e/fixtures/canvas-p3-ids";
import { E2E_CANVAS_STAGING_PROJECT_ID } from "../e2e/fixtures/canvas-staging";
import { E2E_DENSITY_PROJECT_ID } from "../e2e/fixtures/density-ids";
import { E2E_OUTLINE_PROJECT_ID, E2E_TASK_LEAF, E2E_TASK_MILESTONE } from "../e2e/fixtures/outline-ids";
import {
	E2E_EXTERNAL_PROJECT_ID,
	E2E_PROJECT_ID,
	E2E_PROJECT_NO_PKG,
	E2E_RUN_AWAITING,
	E2E_RUN_COMPLETED,
	E2E_RUN_EXT_AWAITING,
	E2E_RUN_EXT_UNCONFIRMED,
	E2E_USER_ID,
} from "../e2e/fixtures/pipeline-ids";
import { seed_pipeline_fixtures } from "../e2e/fixtures/pipelines";
import {
	dispose_runtime_cache,
	HARNESS_API_URL,
	HARNESS_ORIGINS,
	ROOT,
	start_workerd,
	type WorkerdHandle,
} from "../runtime/workerd";
import { d1_test_db, set_test_db, with_test_db } from "../shared/test-db";

const SETUP_TIMEOUT_MS = 180_000;
const RENDER_TIMEOUT_MS = 20_000;
const APPS: readonly AppName[] = ["main", "blog", "media"];

// ─── discovery (synchronous: one test per template) ──────────────────

const read_pages = (app: AppName): RouteFile[] => {
	const dir = join(ROOT, "apps", app, "src", "pages");
	return [...new Bun.Glob("**/*.astro").scanSync({ cwd: dir, onlyFiles: true })].map((path) => ({
		path,
		content: readFileSync(join(dir, path), "utf-8"),
	}));
};

const discovered: Record<AppName, Result<RenderTemplate[], string>> = {
	main: discover("main"),
	blog: discover("blog"),
	media: discover("media"),
};

function discover(app: AppName): Result<RenderTemplate[], string> {
	const result = render_templates(app, read_pages(app));
	return result.ok ? ok(result.value) : err(result.error.message);
}

/**
 * Deliberate, printed skips (`app:template` → reason). Empty today: every
 * discovered page renders. Add an entry only with a reason a reviewer can
 * check — a skip is a page this suite no longer protects.
 */
const SKIPS: Readonly<Partial<Record<string, string>>> = {};

/** Pages whose correct answer is not 200: Astro serves the `404.astro` error page with its own status. */
const EXPECTED_STATUS: Readonly<Partial<Record<string, number>>> = {
	"main:/404": 404,
};

// ─── fixture contexts: param values a template is filled from ───────

/**
 * One context = one coherent set of fixture-backed param values (a run id
 * only makes sense with the project that owns it). A template renders once
 * per context that fills ALL its params; a template no context can fill is
 * a failure, never a skip. Rendered URLs are de-duplicated across contexts.
 */
type Context = {
	name: string;
	app: AppName;
	params: Record<string, string>;
	/** Appended to every path this context fills (query-selected surfaces, e.g. `?profile=`). */
	query?: string;
	/** Restrict to these templates (default: every template whose params it fills). */
	only?: readonly string[];
	/** testids that MUST appear on the rendered page, per template. */
	require?: Readonly<Partial<Record<string, readonly string[]>>>;
	/** Literal substrings that MUST appear in the rendered HTML, per template. */
	contains?: Readonly<Partial<Record<string, readonly string[]>>>;
	/** testids that must NOT appear on any page rendered from this context. */
	forbid?: readonly string[];
};

const RUN_ROUTE = "/project/:project_id/pipeline/runs/:run_id";
const PROJECT_HOME = "/project/:project_id";
const PIPELINE_TEMPLATES = ["/project/:project_id/pipeline", RUN_ROUTE];

/** Variants rendered for a template on top of the bare path (query-selected surfaces). */
const VARIANTS: Readonly<Partial<Record<string, readonly string[]>>> = {
	[PROJECT_HOME]: ["", "?view=list"],
};

/**
 * The crawl's media profile: a GitHub connection synced from the GitHub REST
 * fake (`tests/e2e/fixtures/media-github.ts`) with alpha + the private repo
 * shown and beta hidden, and enough alpha history that the timeline's first
 * page has `has_more`.
 */
const MEDIA_PROFILE_SLUG = "render-crawl";
const MEDIA_PROFILE_TEMPLATES = ["/connections", "/timeline", "/dashboard"];
const MEDIA_GITHUB_USER = "render-crawl-gh";
const MEDIA_GITHUB_TOKEN = "render-crawl-media-token";
const MEDIA_HISTORY_COMMITS = 120;
const MEDIA_SYNC_POLLS = 100;
const MEDIA_SYNC_POLL_MS = 100;
const media_github = create_github_rest_fake();
media_github.register(
	MEDIA_GITHUB_TOKEN,
	media_github_account(MEDIA_GITHUB_USER, { history_commits: MEDIA_HISTORY_COMMITS }),
);

type Seeded = {
	project_slugs: Partial<Record<string, string>>;
	goal_id: string;
	post: { slug: string; uuid: string };
};

const contexts_for = (seeded: Seeded): Context[] => {
	const slug_of = (id: string): string => seeded.project_slugs[id] ?? "";
	const live_pipeline = { forbid: ["pipeline-degraded"] };
	return [
		{
			name: "outline",
			app: "main",
			params: {
				project_id: slug_of(E2E_OUTLINE_PROJECT_ID),
				milestone_id: E2E_TASK_MILESTONE,
				goal_id: seeded.goal_id,
			},
		},
		{
			name: "pipeline · awaiting approval",
			app: "main",
			params: { project_id: slug_of(E2E_PROJECT_ID), run_id: E2E_RUN_AWAITING },
			require: { [RUN_ROUTE]: ["stage-gate-approve", "stage-gate-deny"] },
			...live_pipeline,
		},
		{
			name: "pipeline · completed",
			app: "main",
			params: { project_id: slug_of(E2E_PROJECT_ID), run_id: E2E_RUN_COMPLETED },
			only: PIPELINE_TEMPLATES,
			...live_pipeline,
		},
		{
			name: "external · awaiting approval",
			app: "main",
			params: { project_id: slug_of(E2E_EXTERNAL_PROJECT_ID), run_id: E2E_RUN_EXT_AWAITING },
			require: { [RUN_ROUTE]: ["stage-gate-approve", "stage-gate-external-note"] },
			...live_pipeline,
		},
		{
			name: "external · unconfirmed",
			app: "main",
			params: { project_id: slug_of(E2E_EXTERNAL_PROJECT_ID), run_id: E2E_RUN_EXT_UNCONFIRMED },
			only: PIPELINE_TEMPLATES,
			require: { [RUN_ROUTE]: ["run-unconfirmed"] },
			...live_pipeline,
		},
		{
			name: "pipeline · no package",
			app: "main",
			params: { project_id: slug_of(E2E_PROJECT_NO_PKG) },
			only: [PROJECT_HOME, "/project/:project_id/pipeline"],
		},
		...[E2E_CANVAS_PROJECT_ID, E2E_CANVAS_P3_PROJECT_ID, E2E_CANVAS_STAGING_PROJECT_ID, E2E_DENSITY_PROJECT_ID].map(
			(id): Context => ({
				name: `canvas · ${id}`,
				app: "main",
				params: { project_id: slug_of(id) },
				only: [PROJECT_HOME],
			}),
		),
		{ name: "todo", app: "main", params: { todo_id: E2E_TASK_LEAF } },
		{ name: "blog post", app: "blog", params: { slug: seeded.post.slug, uuid: seeded.post.uuid } },
		{ name: "media", app: "media", params: {} },
		{
			name: "media · synced profile",
			app: "media",
			params: {},
			query: `?profile=${MEDIA_PROFILE_SLUG}`,
			only: MEDIA_PROFILE_TEMPLATES,
			require: {
				"/connections": ["media-visibility-panel"],
				"/timeline": ["media-timeline-group", "media-timeline-load-older"],
			},
			// The connect buttons start OAuth on the API host's mounted route (the nonce cookie + GitHub callback live there), never the media host.
			contains: {
				"/connections": [`data-connect-url="${HARNESS_API_URL}/api/auth/platforms/twitter?profile_id=`],
			},
		},
	];
};

type Planned = { context: Context; path: string };

/** Every concrete URL path for a template, or the params nothing could fill. */
const plan = (template: RenderTemplate, contexts: readonly Context[]): Result<Planned[], string[]> => {
	const planned: Planned[] = [];
	const unfilled = new Set<string>();
	const seen = new Set<string>();
	for (const context of contexts) {
		if (context.app !== template.app) continue;
		if (context.only !== undefined && !context.only.includes(template.template)) continue;
		const filled = fill_template(template.template, context.params);
		if (!filled.ok) {
			for (const name of filled.error) unfilled.add(name);
			continue;
		}
		for (const variant of VARIANTS[template.template] ?? [""]) {
			const path = `${filled.value}${variant}${context.query ?? ""}`;
			if (seen.has(path)) continue;
			seen.add(path);
			planned.push({ context, path });
		}
	}
	if (planned.length > 0) return ok(planned);
	return err(unfilled.size > 0 ? [...unfilled] : template.params);
};

// ─── rendering ───────────────────────────────────────────────────────

/** URLs rendered per app — printed after the crawl so a shrinking crawl is visible in CI logs. */
const rendered_urls: Record<AppName, string[]> = { main: [], blog: [], media: [] };

let main: WorkerdHandle | null = null;
let orchestrator: WorkerdHandle | null = null;
let seeded: Seeded | null = null;

/**
 * The crawl's own session for the seeded E2E user — a real `session` row
 * validated by the Worker's edge `resolveAuth`, so every page (including
 * ones outside the check principal's allowlist) renders as that user. It
 * carries a GitHub access token (the fixture session has none) so the
 * GitHub-backed SSR reads (`/project/create`'s repo list) run; the crawl's
 * outbound handler answers those GitHub calls.
 */
const CRAWL_SESSION_ID = "render-crawl-session";
const SESSION_COOKIE = `auth_session=${CRAWL_SESSION_ID}`;
const SESSION_EXPIRES_AT = 4_070_908_800; // 2099-01-01T00:00:00Z
const GITHUB_API = "https://api.github.com";

/** The unified Worker dispatches on the host prefix: `blog.*` / `media.*` / anything else → main. */
const origin_for = (app: AppName, handle: WorkerdHandle): string => {
	const url = new URL(handle.url);
	if (app === "main") return url.origin;
	return `http://${app}.localhost:${url.port}`;
};

type Rendered = { url: string; status: number; location: string | null; body: string };

const render = async (url: string): Promise<Result<Rendered, string>> => {
	const response = await fetch(url, {
		headers: { cookie: SESSION_COOKIE },
		redirect: "manual",
		signal: AbortSignal.timeout(RENDER_TIMEOUT_MS),
	}).then(
		(res) => ok(res),
		(error: unknown) => err(error instanceof Error ? error.message : String(error)),
	);
	if (!response.ok) return err(`${url}: request failed — ${response.error}`);
	const res = response.value;
	return ok({ url, status: res.status, location: res.headers.get("location"), body: await res.text() });
};

const has_testid = (body: string, testid: string): boolean => body.includes(`data-testid="${testid}"`);

/** Every problem with one rendered document (empty = pass). */
const document_problems = (
	page: Rendered,
	required: readonly string[],
	forbidden: readonly string[],
	contained: readonly string[],
): string[] => {
	const problems: string[] = [];
	if (!page.body.includes("</html>"))
		problems.push(
			`incomplete document (no </html>; ${String(page.body.length)} bytes: ${JSON.stringify(page.body.slice(0, 160))})`,
		);
	for (const testid of ["island-error", "render-error", ...forbidden])
		if (has_testid(page.body, testid)) problems.push(`renders data-testid="${testid}"`);
	for (const testid of required) if (!has_testid(page.body, testid)) problems.push(`missing data-testid="${testid}"`);
	for (const text of contained) if (!page.body.includes(text)) problems.push(`missing ${JSON.stringify(text)}`);
	return problems;
};

const MAX_REDIRECT_HOPS = 3;

/**
 * Render `path` and check it. A 3xx is accepted only for pages that
 * `Astro.redirect`; its same-origin page target is then rendered and checked
 * in turn. API targets (e.g. `/auth/logout` → `/api/auth/logout`) are not
 * followed — fetching them has side effects (logout drops the session).
 */
const check_page = async (
	app: AppName,
	template: RenderTemplate,
	planned: Planned,
	handle: WorkerdHandle,
): Promise<string[]> => {
	const origin = origin_for(app, handle);
	const expected_status = EXPECTED_STATUS[`${app}:${template.template}`] ?? 200;
	const required = planned.context.require?.[template.template] ?? [];
	const forbidden = planned.context.forbid ?? [];
	const contained = planned.context.contains?.[template.template] ?? [];
	let url = `${origin}${planned.path}`;
	for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
		rendered_urls[app].push(url);
		const rendered = await render(url);
		if (!rendered.ok) return [rendered.error];
		const page = rendered.value;
		const label = `${page.url} [${planned.context.name}]`;
		if (page.status >= 300 && page.status < 400) {
			if (!template.expected_redirect)
				return [`${label}: unexpected ${String(page.status)} → ${String(page.location)}`];
			if (page.location === null) return [`${label}: ${String(page.status)} without a Location header`];
			const target = new URL(page.location, url);
			if (target.origin !== origin) return [`${label}: redirects off-origin to ${target.href}`];
			if (target.pathname.startsWith("/api/")) return [];
			url = target.href;
			continue;
		}
		const want = hop === 0 ? expected_status : 200;
		const problems = page.status === want ? [] : [`status ${String(page.status)}, expected ${String(want)}`];
		problems.push(...document_problems(page, hop === 0 ? required : [], forbidden, hop === 0 ? contained : []));
		return problems.map((problem) => `${label}: ${problem}`);
	}
	return [`${url}: more than ${String(MAX_REDIRECT_HOPS)} redirect hops`];
};

// ─── setup: two Workers, fixtures, API-created params ────────────────

/**
 * The main Worker's upstream calls: orchestrator calls are forwarded to the
 * booted orchestrator, pulse answers like the harness default, GitHub's repo
 * list is empty; anything else is refused.
 */
const outbound_for =
	(orchestrator_url: string) =>
	async (request: Request): Promise<Response> => {
		const url = new URL(request.url);
		if (url.origin === HARNESS_ORIGINS.pulse) return new Response(null, { status: 204 });
		const media_sync = media_github.handle(request);
		if (media_sync !== null) return media_sync;
		if (url.origin === GITHUB_API && url.pathname === "/user/repos") return Response.json([]);
		if (url.origin !== HARNESS_ORIGINS.pipelines)
			return Response.json({ error: "outbound fetch blocked by the render crawl" }, { status: 503 });
		const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.text();
		return fetch(new URL(`${url.pathname}${url.search}`, orchestrator_url), {
			method: request.method,
			headers: request.headers,
			body,
		});
	};

const unwrap = <T>(label: string, result: { ok: true; value: T } | { ok: false; error: unknown }): T => {
	if (result.ok) return result.value;
	throw new Error(`${label}: ${JSON.stringify(result.error)}`);
};

const seed_through_api = async (handle: WorkerdHandle): Promise<Omit<Seeded, "project_slugs">> => {
	const client = new ApiClient({
		base_url: `${new URL(handle.url).origin}/api/v1`,
		auth_mode: "cookie",
		default_headers: { cookie: SESSION_COOKIE },
	});
	const goal = unwrap(
		"create goal",
		await client.goals.create({ milestone_id: E2E_TASK_MILESTONE, name: "render-crawl goal" }),
	);
	const post = unwrap(
		"create blog post",
		await client.blog.posts.create({
			slug: "render-crawl-post",
			title: "Render crawl post",
			content: "# Render crawl\n\nseeded through the API.",
			format: "md",
			category: "root",
			tags: ["render"],
		}),
	);
	unwrap(
		"push doc",
		await client.docs.push({
			project_id: E2E_OUTLINE_PROJECT_ID,
			kind: "plan",
			title: "Render crawl plan",
			html: "<h1>Render crawl</h1><p>A seeded plan document.</p>",
		}),
	);
	await seed_media_profile(client);
	return { goal_id: goal.id, post: { slug: post.slug, uuid: post.uuid } };
};

const created_profile = z.object({ profile: z.object({ id: z.string() }) });
const created_account = z.object({ account_id: z.string() });

/** Profile + GitHub connection, synced through the refresh route (background) and polled until listed. */
const seed_media_profile = async (client: ApiClient): Promise<void> => {
	const profile = unwrap(
		"create media profile",
		await client.media.profiles.create({ slug: MEDIA_PROFILE_SLUG, name: "Render crawl" }),
	);
	const profile_id = created_profile.parse(profile).profile.id;
	const account = unwrap(
		"create media connection",
		await client.media.connections.create({
			profile_id,
			platform: "github",
			access_token: MEDIA_GITHUB_TOKEN,
			platform_user_id: MEDIA_GITHUB_USER,
			platform_username: MEDIA_GITHUB_USER,
		}),
	);
	unwrap("refresh media connection", await client.media.connections.refresh(created_account.parse(account).account_id));

	const expected_commits = MEDIA_HISTORY_COMMITS + 8;
	let repos: { full_name: string; commits: { total: number } }[] = [];
	for (let attempt = 0; attempt < MEDIA_SYNC_POLLS && repos.length < 3; attempt++) {
		const listing = unwrap("media visibility", await client.media.profiles.visibility.get(profile_id)).repos;
		if (listing.reduce((total, repo) => total + repo.commits.total, 0) === expected_commits) repos = listing;
		else await Bun.sleep(MEDIA_SYNC_POLL_MS);
	}
	if (repos.length < 3) throw new Error("media GitHub sync never completed");

	for (const name of ["alpha", "secret"]) {
		const repo = `${MEDIA_GITHUB_USER}/${name}`;
		unwrap(
			`show ${repo}`,
			await client.media.profiles.visibility.set_repo(profile_id, {
				repo,
				visible: true,
				commits: true,
				pull_requests: true,
			}),
		);
	}
};

/** Project URLs carry the `project_id` slug (`client.projects.getByName`), read back from the seeded rows. */
const project_slugs = async (): Promise<Record<string, string>> =>
	with_test_db(async (db) => {
		const rows = await db.select({ id: project.id, slug: project.project_id }).from(project);
		return Object.fromEntries(rows.map((row) => [row.id, row.slug]));
	});

beforeAll(async () => {
	const orch = await start_workerd({ worker: "orchestrator" });
	if (!orch.ok) throw new Error(`orchestrator boot failed: ${JSON.stringify(orch.error)}`);
	orchestrator = orch.value;
	await seed_pipeline_fixtures(orchestrator.drizzle);

	const booted = await start_workerd({ worker: "main", outbound: outbound_for(orchestrator.url) });
	if (!booted.ok) throw new Error(`main boot failed: ${JSON.stringify(booted.error)}`);
	main = booted.value;
	set_test_db(d1_test_db(main.drizzle));
	await with_test_db(async (db) => {
		await seed_e2e_fixtures(db);
		await db.insert(session).values({
			id: CRAWL_SESSION_ID,
			userId: E2E_USER_ID,
			expiresAt: SESSION_EXPIRES_AT,
			access_token: "render-crawl-github-token",
		});
	});

	const via_api = await seed_through_api(main);
	seeded = { ...via_api, project_slugs: await project_slugs() };
}, SETUP_TIMEOUT_MS);

afterAll(async () => {
	for (const app of APPS) {
		const templates = discovered[app];
		const count = templates.ok ? templates.value.length : 0;
		process.stderr.write(
			`render crawl: ${app} — ${String(count)} page templates, ${String(rendered_urls[app].length)} URLs rendered\n`,
		);
	}
	set_test_db(null);
	await main?.dispose();
	await orchestrator?.dispose();
	await dispose_runtime_cache();
});

// ─── the crawl ───────────────────────────────────────────────────────

describe("render crawl: page discovery", () => {
	for (const app of APPS) {
		test(`${app}: discovers pages`, () => {
			const result = discovered[app];
			expect(result.ok ? null : result.error).toBeNull();
			if (result.ok) expect(result.value.length).toBeGreaterThan(0);
		});
	}
});

for (const app of APPS) {
	const result = discovered[app];
	const templates = result.ok ? result.value : [];
	describe(`render crawl: ${app}`, () => {
		for (const template of templates) {
			const skip = SKIPS[`${app}:${template.template}`];
			if (skip !== undefined) {
				process.stderr.write(`render crawl: SKIP ${app}:${template.template} — ${skip}\n`);
				test.skip(`${template.template} (${skip})`, () => {});
				continue;
			}
			test(
				template.template,
				async () => {
					if (main === null || seeded === null) throw new Error("render crawl setup did not complete");
					const planned = plan(template, contexts_for(seeded));
					expect(planned.ok ? null : `no fixture context fills params: ${planned.error.join(", ")}`).toBeNull();
					if (!planned.ok) return;
					const problems: string[] = [];
					for (const entry of planned.value) problems.push(...(await check_page(app, template, entry, main)));
					expect(problems).toEqual([]);
				},
				RENDER_TIMEOUT_MS * 6,
			);
		}
	});
}
