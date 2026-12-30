/**
 * The render crawl's route plan and fixture environment — shared by the crawl
 * (`tests/render/crawl.test.ts`) and the screenshot census
 * (`tests/census/census.ts`), so both visit exactly the same pages as the
 * same seeded user.
 *
 * - discovery: every `apps/<app>/src/pages/**\/*.astro` as a `RenderTemplate`;
 * - contexts: coherent fixture-backed param sets a template is filled from;
 * - `boot_render_env`: boots the orchestrator + main bundles in workerd and
 *   seeds them (fixtures, the crawl session, API-created params).
 */
import { readFileSync } from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import { join } from "node:path";
import { ApiClient } from "@devpad/api";
import { project, session, user } from "@devpad/schema/database/schema";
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
import {
	E2E_INBOX_CONSUMER_PROJECT_ID,
	E2E_INBOX_MIRROR_PROJECT_ID,
	E2E_INBOX_PENDING_PROJECT_ID,
	E2E_INBOX_UNLISTED_PROJECT_ID,
	E2E_SESSION_NO_INSTALLATIONS,
	E2E_TASK_MIRROR_DETACHED,
	E2E_TASK_MIRROR_OPEN,
	E2E_TASK_MIRROR_RELEASED,
} from "../e2e/fixtures/github-issues-ids";
import { E2E_OUTLINE_PROJECT_ID, E2E_TASK_CHILD_1, E2E_TASK_MILESTONE } from "../e2e/fixtures/outline-ids";
import { E2E_SCAN_PROJECT_ID } from "../e2e/fixtures/scan-review-ids";
import {
	E2E_EXTERNAL_PROJECT_ID,
	E2E_PROJECT_ID,
	E2E_PROJECT_NO_PKG,
	E2E_RUN_AWAITING,
	E2E_RUN_COMPLETED,
	E2E_RUN_EXT_AWAITING,
	E2E_RUN_EXT_SUPERSEDED,
	E2E_RUN_EXT_UNCONFIRMED,
	E2E_USER_ID,
} from "../e2e/fixtures/pipeline-ids";
import { seed_pipeline_fixtures } from "../e2e/fixtures/pipelines";
import { HARNESS_API_URL, HARNESS_ORIGINS, ROOT, start_workerd, type WorkerdHandle } from "../runtime/workerd";
import { pulse_upstream } from "./pulse-fixture";
import { d1_test_db, set_test_db, with_test_db } from "../shared/test-db";

export type { AppName, RenderTemplate } from "../../scripts/page-routes";

export const APPS: readonly AppName[] = ["main", "blog", "media"];

// ─── discovery ───────────────────────────────────────────────────────

const read_pages = (app: AppName): RouteFile[] => {
	const dir = join(ROOT, "apps", app, "src", "pages");
	return [...new Bun.Glob("**/*.astro").scanSync({ cwd: dir, onlyFiles: true })].map((path) => ({
		path,
		content: readFileSync(join(dir, path), "utf-8"),
	}));
};

export function discover(app: AppName): Result<RenderTemplate[], string> {
	const result = render_templates(app, read_pages(app));
	return result.ok ? ok(result.value) : err(result.error.message);
}

/**
 * Deliberate, printed skips (`app:template` → reason). Empty today: every
 * discovered page renders. Add an entry only with a reason a reviewer can
 * check — a skip is a page this suite no longer protects.
 */
export const SKIPS: Readonly<Partial<Record<string, string>>> = {};

/** Pages whose correct answer is not 200: the error pages answer with the status they render. */
export const EXPECTED_STATUS: Readonly<Partial<Record<string, number>>> = {
	"main:/404": 404,
	"main:/401": 401,
};

/**
 * API error codes that must never reach a page as visible text — the symptom
 * of an error rendered as a raw body (`/project/create` once answered with
 * the bare text "AUTHENTICATION_ERROR").
 */
export const RAW_ERROR_CODES = ["AUTHENTICATION_ERROR", "VALIDATION_ERROR", "NOT_FOUND"] as const;

/** The document's visible text: scripts, styles, comments and tags removed. */
export const visible_text = (html: string): string =>
	html
		.replace(/<script\b[\s\S]*?<\/script>/gi, " ")
		.replace(/<style\b[\s\S]*?<\/style>/gi, " ")
		.replace(/<!--[\s\S]*?-->/g, " ")
		.replace(/<[^>]*>/g, " ");

// ─── fixture contexts: param values a template is filled from ───────

/**
 * One context = one coherent set of fixture-backed param values (a run id
 * only makes sense with the project that owns it). A template renders once
 * per context that fills ALL its params; a template no context can fill is
 * a failure, never a skip. Rendered URLs are de-duplicated across contexts.
 */
export type Context = {
	name: string;
	app: AppName;
	/** Short label standing in for the param values in a census shot key (`run-awaiting`, `project-docs-outline`). */
	tag?: string;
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

export const RUN_ROUTE = "/project/:project_id/pipeline/runs/:run_id";
export const PROJECT_HOME = "/project/:project_id";
const PULSE_ROUTE = "/project/:project_id/pulse";
const PIPELINE_TEMPLATES = ["/project/:project_id/pipeline", RUN_ROUTE];

/** Variants rendered for a template on top of the bare path (query-selected surfaces). */
export const VARIANTS: Readonly<Partial<Record<string, readonly string[]>>> = {
	[PROJECT_HOME]: ["", "?view=list", "?view=list&group=parent"],
	"/project/:project_id/pipeline": ["", "?tab=dashboard", "?tab=grants", "?tab=templates"],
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

export type Seeded = {
	project_slugs: Partial<Record<string, string>>;
	goal_id: string;
	post: { slug: string; uuid: string };
};

/** Census key tag per canvas fixture project. */
const CANVAS_TAGS: Readonly<Record<string, string>> = {
	[E2E_CANVAS_PROJECT_ID]: "canvas",
	[E2E_CANVAS_P3_PROJECT_ID]: "canvas-p3",
	[E2E_CANVAS_STAGING_PROJECT_ID]: "canvas-staging",
	[E2E_DENSITY_PROJECT_ID]: "density",
};

export const canvas_context_name = (id: string): string => `canvas · ${id}`;

export const contexts_for = (seeded: Seeded): Context[] => {
	const slug_of = (id: string): string => seeded.project_slugs[id] ?? "";
	const live_pipeline = { forbid: ["pipeline-degraded"] };
	return [
		{
			name: "outline",
			app: "main",
			tag: "outline",
			params: {
				project_id: slug_of(E2E_OUTLINE_PROJECT_ID),
				milestone_id: E2E_TASK_MILESTONE,
				goal_id: seeded.goal_id,
			},
			// The populated pulse fixture project: the overview renders its KPI strip, not the SDK empty state.
			// /account has no params, so this (the first main context) is the one that plans it — the github
			// section + installation rows are the 5.7 /account page's proof.
			require: { [PULSE_ROUTE]: ["pulse-kpis"], "/account": ["github-section", "github-installation"] },
		},
		{
			name: "pipeline · awaiting approval",
			app: "main",
			tag: "awaiting",
			params: { project_id: slug_of(E2E_PROJECT_ID), run_id: E2E_RUN_AWAITING },
			// Pulse answers this project with empty 204s: the overview shows the SDK empty state.
			require: { [RUN_ROUTE]: ["stage-gate-approve", "stage-gate-deny"], [PULSE_ROUTE]: ["pulse-empty"] },
			...live_pipeline,
		},
		{
			name: "pipeline · completed",
			app: "main",
			tag: "completed",
			params: { project_id: slug_of(E2E_PROJECT_ID), run_id: E2E_RUN_COMPLETED },
			only: PIPELINE_TEMPLATES,
			...live_pipeline,
		},
		{
			name: "external · awaiting approval",
			app: "main",
			tag: "ext-awaiting",
			params: { project_id: slug_of(E2E_EXTERNAL_PROJECT_ID), run_id: E2E_RUN_EXT_AWAITING },
			require: { [RUN_ROUTE]: ["stage-gate-approve", "stage-gate-external-note"] },
			...live_pipeline,
		},
		{
			name: "external · unconfirmed",
			app: "main",
			tag: "ext-unconfirmed",
			params: { project_id: slug_of(E2E_EXTERNAL_PROJECT_ID), run_id: E2E_RUN_EXT_UNCONFIRMED },
			only: PIPELINE_TEMPLATES,
			require: { [RUN_ROUTE]: ["run-unconfirmed"] },
			...live_pipeline,
		},
		{
			// A superseded run renders its terminal state plus the
			// "superseded by <short sha>" link to the run that replaced it.
			name: "external · superseded",
			app: "main",
			tag: "ext-superseded",
			params: { project_id: slug_of(E2E_EXTERNAL_PROJECT_ID), run_id: E2E_RUN_EXT_SUPERSEDED },
			only: PIPELINE_TEMPLATES,
			require: { [RUN_ROUTE]: ["run-superseded-by", "run-status"] },
			...live_pipeline,
		},
		{
			name: "pipeline · no package",
			app: "main",
			tag: "nopkg",
			params: { project_id: slug_of(E2E_PROJECT_NO_PKG) },
			only: [PROJECT_HOME, "/project/:project_id/pipeline"],
		},
		...[E2E_CANVAS_PROJECT_ID, E2E_CANVAS_P3_PROJECT_ID, E2E_CANVAS_STAGING_PROJECT_ID, E2E_DENSITY_PROJECT_ID].map(
			(id): Context => ({
				name: canvas_context_name(id),
				app: "main",
				tag: CANVAS_TAGS[id],
				params: { project_id: slug_of(id) },
				only: [PROJECT_HOME],
			}),
		),
		{
			name: "scan review",
			app: "main",
			tag: "scan",
			params: { project_id: slug_of(E2E_SCAN_PROJECT_ID) },
			only: ["/project/:project_id/tasks/update"],
			contains: { "/project/:project_id/tasks/update": ["src/removed.ts", "ignore updates"] },
		},
		// child-1 carries a description and non-default progress/priority, so the editor's fields are checkable.
		{ name: "todo", app: "main", tag: "task", params: { todo_id: E2E_TASK_CHILD_1 } },
		// devpad-inbox (task 5.7): the mirror/consumer project homes and the mirrored editors.
		// The chips are NOT crawl requires: the bare PROJECT_HOME renders the canvas, whose map
		// LOD hides issue/upstream chips, and a require applies to every variant of a template —
		// the chips are proven by the census node-LOD states and the e2e spec instead.
		{
			name: "inbox · mirror",
			app: "main",
			tag: "inbox-up",
			params: { project_id: slug_of(E2E_INBOX_MIRROR_PROJECT_ID) },
			only: [PROJECT_HOME],
		},
		{
			name: "inbox · consumer",
			app: "main",
			tag: "inbox",
			params: { project_id: slug_of(E2E_INBOX_CONSUMER_PROJECT_ID) },
			only: [PROJECT_HOME],
		},
		{
			name: "todo mirror",
			app: "main",
			tag: "mirror",
			params: { todo_id: E2E_TASK_MIRROR_OPEN },
			only: ["/todo/:todo_id"],
			require: {
				"/todo/:todo_id": ["task-locked-title", "task-locked-edit-link", "task-status-locked", "task-status-caption"],
			},
		},
		{
			name: "todo mirror-released",
			app: "main",
			tag: "mirror-released",
			params: { todo_id: E2E_TASK_MIRROR_RELEASED },
			only: ["/todo/:todo_id"],
			require: { "/todo/:todo_id": ["task-locked-title", "task-status-caption"] },
		},
		{
			name: "todo mirror-detached",
			app: "main",
			tag: "mirror-detached",
			params: { todo_id: E2E_TASK_MIRROR_DETACHED },
			only: ["/todo/:todo_id"],
			require: { "/todo/:todo_id": ["task-detached-note"] },
		},
		{
			// The mapped repo's picker with its live sync-state line ("synced 4m ago · 12 open
			// issues mirrored" + sync now) — D8's settings surface.
			name: "inbox · settings",
			app: "main",
			tag: "inbox",
			params: { project_id: slug_of(E2E_INBOX_MIRROR_PROJECT_ID) },
			only: ["/project/:project_id/settings"],
			require: { "/project/:project_id/settings": ["repo-picker", "repo-sync-status", "repo-sync-now"] },
		},
		{
			// The picker of a repo that has never been reconciled: the "first sync
			// pending" line (census `repo-sync-pending`).
			name: "inbox · settings pending",
			app: "main",
			tag: "inbox-pending",
			params: { project_id: slug_of(E2E_INBOX_PENDING_PROJECT_ID) },
			only: ["/project/:project_id/settings"],
			require: { "/project/:project_id/settings": ["repo-picker", "repo-sync-status"] },
		},
		{
			// The picker of a repo that is in NO github app installation: the
			// "not in your github app" warning (census `repo-not-in-app`).
			name: "inbox · settings unlisted",
			app: "main",
			tag: "inbox-unlisted",
			params: { project_id: slug_of(E2E_INBOX_UNLISTED_PROJECT_ID) },
			only: ["/project/:project_id/settings"],
			require: { "/project/:project_id/settings": ["repo-picker", "repo-sync-status"] },
		},
		{ name: "blog post", app: "blog", tag: "post", params: { slug: seeded.post.slug, uuid: seeded.post.uuid } },
		{ name: "media", app: "media", params: {} },
		{
			name: "media · synced profile",
			app: "media",
			tag: "profile",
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

/** `variant` is the `VARIANTS` suffix the path carries (`""` for the bare path). */
export type Planned = { context: Context; path: string; variant: string };

/** Every concrete URL path for a template, or the params nothing could fill. */
export const plan = (template: RenderTemplate, contexts: readonly Context[]): Result<Planned[], string[]> => {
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
			planned.push({ context, path, variant });
		}
	}
	if (planned.length > 0) return ok(planned);
	return err(unfilled.size > 0 ? [...unfilled] : template.params);
};

// ─── rendering primitives ────────────────────────────────────────────

/**
 * The crawl's own session for the seeded E2E user — a real `session` row
 * validated by the Worker's edge `resolveAuth`, so every page (including
 * ones outside the check principal's allowlist) renders as that user. It
 * carries a GitHub access token (the fixture session has none) so the
 * GitHub-backed SSR reads (`/project/create`'s repo list) run; the crawl's
 * outbound handler answers those GitHub calls.
 */
const CRAWL_SESSION_ID = "render-crawl-session";
export const SESSION_COOKIE_NAME = "auth_session";
export const SESSION_COOKIE_VALUE = CRAWL_SESSION_ID;
const SESSION_COOKIE = `${SESSION_COOKIE_NAME}=${CRAWL_SESSION_ID}`;
/**
 * A second session for the same user WITHOUT a GitHub access token — the
 * state `/project/create`'s "connect GitHub" path renders for (and the one
 * the Playwright fixture session is in).
 */
const NO_GITHUB_SESSION_ID = "render-crawl-session-no-github";
export const NO_GITHUB_SESSION_COOKIE_VALUE = NO_GITHUB_SESSION_ID;
export const NO_GITHUB_SESSION_COOKIE = `${SESSION_COOKIE_NAME}=${NO_GITHUB_SESSION_ID}`;
/**
 * The zero-installation user's session (github-issues fixture) — the census
 * `github-not-connected` state swaps this cookie in, the same way `no-github`
 * swaps the token-less session.
 */
export const NO_INSTALLATIONS_SESSION_COOKIE_VALUE = E2E_SESSION_NO_INSTALLATIONS;
const SESSION_EXPIRES_AT = 4_070_908_800; // 2099-01-01T00:00:00Z
const GITHUB_API = "https://api.github.com";

/**
 * devpad-inbox (plan 5.7): the census/crawl boot configures a throwaway GitHub
 * App — dummy id/slug/client id plus a per-process generated PKCS#8 key, never
 * committed — passed as `start_workerd` per-caller overrides so
 * `test:integration:workerd` keeps its current env. Without it `install_url`
 * doesn't exist and /account's connected states can't render. "Not configured"
 * is proven by the local e2e harness instead, which has no App.
 */
const { privateKey: github_app_private_key } = generateKeyPairSync("rsa", {
	modulusLength: 2048,
	privateKeyEncoding: { type: "pkcs8", format: "pem" },
	publicKeyEncoding: { type: "spki", format: "pem" },
});
const GITHUB_APP_OVERRIDES: Readonly<Record<string, string>> = {
	GITHUB_APP_ID: "1916",
	GITHUB_APP_SLUG: "devpad-render-crawl",
	GITHUB_APP_CLIENT_ID: "Iv1rendercrawl01",
	GITHUB_APP_PRIVATE_KEY: github_app_private_key,
	GITHUB_APP_WEBHOOK_SECRET: "render-crawl-webhook-secret",
	GITHUB_APP_CLIENT_SECRET: "render-crawl-client-secret",
};

/** The one repo the crawl user's GitHub account lists: `/project/create`'s importer has something to import. */
export const IMPORT_REPO = {
	id: 424_242,
	name: "render-crawl-import",
	full_name: "render-crawl-gh/render-crawl-import",
	description: "A repo the census imports on the create page.",
	html_url: "https://github.com/render-crawl-gh/render-crawl-import",
	private: true,
} as const;

/** The unified Worker dispatches on the host prefix: `blog.*` / `media.*` / anything else → main. */
export const origin_for = (app: AppName, handle: WorkerdHandle): string => {
	const url = new URL(handle.url);
	if (app === "main") return url.origin;
	return `http://${app}.localhost:${url.port}`;
};

export type Rendered = { url: string; status: number; location: string | null; body: string };

export const render = async (
	url: string,
	timeout_ms: number,
	cookie: string | null = SESSION_COOKIE,
): Promise<Result<Rendered, string>> => {
	const response = await fetch(url, {
		headers: cookie === null ? {} : { cookie },
		redirect: "manual",
		signal: AbortSignal.timeout(timeout_ms),
	}).then(
		(res) => ok(res),
		(error: unknown) => err(error instanceof Error ? error.message : String(error)),
	);
	if (!response.ok) return err(`${url}: request failed — ${response.error}`);
	const res = response.value;
	return ok({ url, status: res.status, location: res.headers.get("location"), body: await res.text() });
};

// ─── setup: two Workers, fixtures, API-created params ────────────────

/**
 * The pulse project with populated read bodies (`pulse-fixture.ts`): the
 * outline project, whose context the census pulse tab states run on. Every
 * other project gets the harness default empty 204 — the pipeline project's
 * pulse page covers the empty states.
 */
export const PULSE_POPULATED_PROJECT_ID = E2E_OUTLINE_PROJECT_ID;

/**
 * The main Worker's upstream calls: orchestrator calls are forwarded to the
 * booted orchestrator, pulse answers from the pulse fixture (populated for one
 * project, empty 204 otherwise), GitHub's repo list holds `IMPORT_REPO`; anything else is refused.
 */
const outbound_for =
	(orchestrator_url: string) =>
	async (request: Request): Promise<Response> => {
		const url = new URL(request.url);
		if (url.origin === HARNESS_ORIGINS.pulse) return pulse_upstream(request, PULSE_POPULATED_PROJECT_ID);
		const media_sync = media_github.handle(request);
		if (media_sync !== null) return media_sync;
		if (url.origin === GITHUB_API && url.pathname === "/user/repos") return Response.json([IMPORT_REPO]);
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

/**
 * A third boot: the same bundle WITHOUT the GitHub App config — the
 * not-configured environment (`/account`'s `github-not-configured` note).
 * It has its own D1 with just the E2E user + a dedicated session, so
 * `/account` authenticates and renders the not-configured empty state.
 * The census `github-not-configured` state navigates here mid-shot.
 */
const NO_APP_SESSION_ID = "render-crawl-session-no-app";
export const NO_APP_SESSION_COOKIE_VALUE = NO_APP_SESSION_ID;
/** Fixed seed timestamp for the unconfigured boot's user row (no ambient clock). */
const UNCONFIGURED_SEED_AT = "2026-01-01T00:00:00.000Z";
/** Filled in by `boot_render_env` once the unconfigured main is booted. */
export const UNCONFIGURED_ORIGIN: { value: string } = { value: "" };

/** User + session only — the unconfigured D1 has no other fixtures. */
const seed_unconfigured_session = async (handle: WorkerdHandle): Promise<void> => {
	set_test_db(d1_test_db(handle.drizzle));
	await with_test_db(async (db) => {
		await db
			.insert(user)
			.values({
				id: E2E_USER_ID,
				name: "E2E Test User",
				email: `${E2E_USER_ID}@test.example`,
				email_verified: UNCONFIGURED_SEED_AT,
				image_url: "https://example.com/x.png",
				github_id: 900_000_002,
			})
			.onConflictDoNothing();
		await db
			.insert(session)
			.values({ id: NO_APP_SESSION_ID, userId: E2E_USER_ID, expiresAt: SESSION_EXPIRES_AT, access_token: null })
			.onConflictDoNothing();
	});
};

export type RenderEnv = { main: WorkerdHandle; orchestrator: WorkerdHandle; seeded: Seeded };

/**
 * Boot the orchestrator and main bundles and seed them: the pipelines fixture
 * into the orchestrator's D1, the E2E fixture set + the crawl session into
 * main's D1 (registered as the active `TestDb`), then the API-created params,
 * then the not-configured second main (user + session only).
 * `on_boot` receives each handle as soon as it exists so the caller can
 * dispose it even when a later step throws.
 */
export const boot_render_env = async (on_boot: (handle: WorkerdHandle) => void): Promise<RenderEnv> => {
	const orch = await start_workerd({ worker: "orchestrator" });
	if (!orch.ok) throw new Error(`orchestrator boot failed: ${JSON.stringify(orch.error)}`);
	const orchestrator = orch.value;
	on_boot(orchestrator);
	await seed_pipeline_fixtures(orchestrator.drizzle);

	const booted = await start_workerd({
		worker: "main",
		outbound: outbound_for(orchestrator.url),
		// The seeded user must be a pipeline operator, or their gates are not in the queue.
		overrides: { ...GITHUB_APP_OVERRIDES, PIPELINES_OPERATOR_IDS: E2E_USER_ID },
	});
	if (!booted.ok) throw new Error(`main boot failed: ${JSON.stringify(booted.error)}`);
	const main = booted.value;
	on_boot(main);
	set_test_db(d1_test_db(main.drizzle));
	await with_test_db(async (db) => {
		await seed_e2e_fixtures(db);
		await db.insert(session).values({
			id: CRAWL_SESSION_ID,
			userId: E2E_USER_ID,
			expiresAt: SESSION_EXPIRES_AT,
			access_token: "render-crawl-github-token",
		});
		await db.insert(session).values({ id: NO_GITHUB_SESSION_ID, userId: E2E_USER_ID, expiresAt: SESSION_EXPIRES_AT });
	});

	const via_api = await seed_through_api(main);
	// Read the slugs BEFORE the unconfigured seed repoints the active TestDb at its own D1.
	const slugs = await project_slugs();
	const unconfigured = await start_workerd({ worker: "main", outbound: outbound_for(orchestrator.url) });
	if (!unconfigured.ok) throw new Error(`unconfigured main boot failed: ${JSON.stringify(unconfigured.error)}`);
	on_boot(unconfigured.value);
	await seed_unconfigured_session(unconfigured.value);
	set_test_db(d1_test_db(main.drizzle));
	UNCONFIGURED_ORIGIN.value = unconfigured.value.url;
	return { main, orchestrator, seeded: { ...via_api, project_slugs: slugs } };
};
