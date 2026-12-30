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
 * `island-error` / `render-error` testid and no raw API error code as visible
 * text — the SSR failures a status code alone does not reveal. Context-specific requirements (the approve control
 * on an awaiting-approval run, no degraded banner while the orchestrator is
 * up) ride on the contexts in `./routes.ts` (shared with the screenshot census).
 *
 * Run with `bun run test:render` (builds both bundles first).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { reviews_pending_response } from "@devpad/schema/validation";
import type { Result } from "@f0rbit/corpus";
import { dispose_runtime_cache, type WorkerdHandle } from "../runtime/workerd";
import { set_test_db } from "../shared/test-db";
import {
	type AppName,
	APPS,
	boot_render_env,
	contexts_for,
	discover,
	EXPECTED_STATUS,
	NO_GITHUB_SESSION_COOKIE,
	origin_for,
	type Planned,
	plan,
	RAW_ERROR_CODES,
	type Rendered,
	render,
	type RenderTemplate,
	type Seeded,
	SKIPS,
	visible_text,
} from "./routes";

const SETUP_TIMEOUT_MS = 180_000;
const RENDER_TIMEOUT_MS = 20_000;

// ─── discovery (synchronous: one test per template) ──────────────────

const discovered: Record<AppName, Result<RenderTemplate[], string>> = {
	main: discover("main"),
	blog: discover("blog"),
	media: discover("media"),
};

// ─── rendering ───────────────────────────────────────────────────────

/** URLs rendered per app — printed after the crawl so a shrinking crawl is visible in CI logs. */
const rendered_urls: Record<AppName, string[]> = { main: [], blog: [], media: [] };

const booted: WorkerdHandle[] = [];
let main: WorkerdHandle | null = null;
let seeded: Seeded | null = null;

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
	const text = visible_text(page.body);
	for (const code of RAW_ERROR_CODES)
		if (text.includes(code)) problems.push(`renders the raw error code ${code} as text`);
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
		const rendered = await render(url, RENDER_TIMEOUT_MS);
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

beforeAll(async () => {
	const env = await boot_render_env((handle) => {
		booted.push(handle);
	});
	main = env.main;
	seeded = env.seeded;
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
	for (const handle of booted.toReversed()) await handle.dispose();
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

// ─── queue links: what "Waiting on you" hands out ────────────────────

/** `path` must render as a page, following the permanent redirects a link may pass through. */
const follow_link = async (url: string, hop = 0): Promise<string[]> => {
	const rendered = await render(url, RENDER_TIMEOUT_MS);
	if (!rendered.ok) return [rendered.error];
	const page = rendered.value;
	if (page.status >= 300 && page.status < 400 && page.location !== null && hop < MAX_REDIRECT_HOPS)
		return follow_link(new URL(page.location, url).href, hop + 1);
	const problems = page.status === 200 ? [] : [`status ${String(page.status)}, expected 200`];
	return [...problems, ...document_problems(page, [], [], [])].map((problem) => `${url}: ${problem}`);
};

describe("render crawl: queue links", () => {
	test(
		"every /reviews/pending link renders",
		async () => {
			if (main === null) throw new Error("render crawl setup did not complete");
			const origin = origin_for("main", main);
			const listed = await render(`${origin}/api/v1/reviews/pending`, RENDER_TIMEOUT_MS);
			if (!listed.ok) throw new Error(listed.error);
			const { items } = reviews_pending_response.parse(JSON.parse(listed.value.body));
			const kinds = new Set(items.map((item) => item.kind));
			expect([kinds.has("pipeline_gate"), kinds.has("scan_diff")]).toEqual([true, true]);
			const problems: string[] = [];
			for (const item of items) problems.push(...(await follow_link(`${origin}${item.path}`)));
			expect(problems).toEqual([]);
		},
		RENDER_TIMEOUT_MS * 6,
	);
});

// ─── error answers: styled pages with the exact status ───────────────

/** One request outside the crawl's template plan, checked like a crawled page. */
const check_answer = async (
	path: string,
	/** `undefined` = the crawl's session, `null` = signed out. */
	cookie: string | null | undefined,
	status: number,
	required: readonly string[],
): Promise<string[]> => {
	if (main === null) return ["render crawl setup did not complete"];
	const url = `${origin_for("main", main)}${path}`;
	const rendered = await render(url, RENDER_TIMEOUT_MS, cookie);
	if (!rendered.ok) return [rendered.error];
	const page = rendered.value;
	const problems = page.status === status ? [] : [`status ${String(page.status)}, expected ${String(status)}`];
	problems.push(...document_problems(page, required, [], []));
	return problems.map((problem) => `${url}: ${problem}`);
};

describe("render crawl: error answers", () => {
	// Without a GitHub token the repo list 401s; the page stays usable (200)
	// and offers to connect GitHub instead of answering with the raw error.
	test(
		"/project/create without a GitHub token offers to connect GitHub",
		async () => {
			const problems = await check_answer("/project/create", NO_GITHUB_SESSION_COOKIE, 200, ["github-connect"]);
			expect(problems).toEqual([]);
		},
		RENDER_TIMEOUT_MS,
	);

	test(
		"a page's 401 signal renders the sign-in error page",
		async () => {
			const problems = await check_answer("/project/create", null, 401, ["error-state", "error-sign-in"]);
			expect(problems).toEqual([]);
		},
		RENDER_TIMEOUT_MS,
	);

	test(
		"rethrow() of an upstream 404 renders the error page with its status",
		async () => {
			const problems = await check_answer("/project/render-crawl-missing/history", undefined, 404, ["error-state"]);
			expect(problems).toEqual([]);
		},
		RENDER_TIMEOUT_MS,
	);
});
