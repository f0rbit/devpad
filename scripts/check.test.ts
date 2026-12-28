/**
 * Tests for the check contract suite (phase 3, task 3.7). Fetch and the
 * page-file list are injected; every wire body mirrors the real shapes.
 * Each test exercises one non-vacuous failure mode: a 500 route, an
 * island-error, exceptions > 0, an exceptions-query error, an invisible
 * allowlisted project, zero routes and an empty allowlist. Identity
 * acquisition failures are covered in check-identity.test.ts.
 */
import { describe, expect, test } from "bun:test";
import { CHECK_SESSION_SCOPE, type cloudflare_observability_output } from "@devpad/schema/contracts";
import type { ProfileTimelineResponse } from "@devpad/schema/media";
import { assess_media_timeline, run_checks, resolve_since, type CheckRow } from "./check";
import type { RouteFile } from "./page-routes";
import type { FetchFn } from "./smoke";

const BASE = "https://main.example";
const ORCH = "https://orchestrator.example";
const SESSION = "sess_abc";

const project_row = { id: "proj_1", project_id: "devpad", name: "devpad" };

const page = (path: string, content = ""): RouteFile => ({ path, content });

const PROJECT_FILES: RouteFile[] = [page("project/[project_id]/pulse.astro"), page("project/[project_id]/index.astro")];

const base_page_files = [
	...PROJECT_FILES,
	page("docs.astro"),
	page("project/[project_id]/overview.astro", "Astro.redirect"),
];

const healthy_canvas = "<article data-canvas-node></article><article data-canvas-node></article>";

const healthy_pages = {
	"/project/devpad": `<html>${healthy_canvas}</html>`,
	"/project/devpad/pulse": "<html>tabs</html>",
	"/project/devpad/overview": "<html>ignored</html>",
	"/docs": "<html>docs</html>",
};

/** Two tasks the API reports — matching the two SSR-rendered canvas nodes above. */
const TWO_TASKS = [{ id: "task_1" }, { id: "task_2" }];

const timeline_meta = {
	profile_id: "profile_1",
	profile_slug: "public-timeline",
	profile_name: "Public timeline",
	generated_at: "2026-12-05T00:00:00.000Z",
	has_more: false,
	next_before: null,
};

/** No account connected yet (prod before Phase 2): valid, zero groups. */
const empty_timeline = { meta: timeline_meta, data: { groups: [] } } satisfies ProfileTimelineResponse;

const commit = (id: string, timestamp: string) => ({
	id,
	platform: "github" as const,
	type: "commit" as const,
	timestamp,
	title: `commit ${id}`,
	url: `https://github.com/f0rbit/devpad/commit/${id}`,
	payload: {
		type: "commit" as const,
		sha: id,
		message: `commit ${id}`,
		repo: "f0rbit/devpad",
		branch: "main",
		additions: 1,
		deletions: 0,
		files_changed: 1,
	},
});

type Call = { method: string; url: string; headers: Headers; init?: RequestInit };

const respond = (status: number, body: unknown, type = "application/json"): Response =>
	new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": type } });

const build_fetch = (options: {
	pages?: Record<string, string>;
	page_status?: (path: string) => number;
	projects_status?: number;
	tasks?: unknown[];
	tasks_status?: number;
	exceptions?: { status: number; body: unknown };
	cancel_status?: number;
	read_status?: number;
	packages_status?: number;
	blog?: number;
	media?: number;
	media_timeline?: { status: number; body: unknown };
}) => {
	const calls: Call[] = [];
	const do_fetch: FetchFn = (input, init) => {
		const method = init?.method ?? "GET";
		const raw_url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		const url = new URL(raw_url);
		calls.push({ method, url: raw_url, headers: new Headers(init?.headers), init });

		if (method === "GET" && url.host === "main.example" && url.pathname === "/api/v1/projects") {
			const status = options.projects_status ?? 200;
			return Promise.resolve(respond(status, status === 200 ? project_row : { error: "not_found" }));
		}
		if (method === "GET" && url.host === "main.example" && url.pathname === "/api/v1/tasks") {
			const status = options.tasks_status ?? 200;
			return Promise.resolve(respond(status, status === 200 ? (options.tasks ?? TWO_TASKS) : { error: "not_found" }));
		}
		if (
			method === "GET" &&
			url.host === "main.example" &&
			url.pathname === "/api/v1/profiles/public-timeline/timeline"
		) {
			const result = options.media_timeline ?? { status: 200, body: empty_timeline };
			return Promise.resolve(respond(result.status, result.body));
		}
		if (
			method === "GET" &&
			url.host === "main.example" &&
			options.pages !== undefined &&
			url.pathname in options.pages
		) {
			const status = options.page_status?.(url.pathname) ?? 200;
			return Promise.resolve(
				respond(status, options.pages[url.pathname] ?? "", status >= 300 ? "text/plain" : "text/html"),
			);
		}
		if (method === "GET" && url.pathname === "/ops/exceptions") {
			const result = options.exceptions ?? {
				status: 200,
				body: {
					ok: true,
					value: {
						script: "devpad-unified",
						since: "2026-12-05T00:00:00.000Z",
						exception_count: 0,
						samples: [],
					} satisfies cloudflare_observability_output,
				},
			};
			return Promise.resolve(respond(result.status, result.body));
		}
		if (method === "POST" && url.pathname === "/runs/check-probe/cancel")
			return Promise.resolve(respond(options.cancel_status ?? 401, { ok: false, error: { code: "unauthorized" } }));
		if (
			method === "GET" &&
			url.host === new URL(base_input.orchestrator_base).host &&
			url.pathname !== "/ops/exceptions"
		)
			return Promise.resolve(respond(options.read_status ?? 401, { ok: false, error: { code: "unauthorized" } }));
		if (method === "POST" && url.pathname === "/packages")
			return Promise.resolve(
				respond(options.packages_status ?? 403, {
					ok: false,
					error: { code: "insufficient_scope", required: "packages:write" },
				}),
			);
		if (method === "GET" && url.pathname === "/") {
			const status = url.host.startsWith("blog") ? (options.blog ?? 200) : (options.media ?? 200);
			return Promise.resolve(respond(status, "<html>public</html>", "text/html"));
		}
		return Promise.reject(new Error(`no route matched ${method} ${raw_url}`));
	};
	return { do_fetch, calls };
};

const base_input = {
	target: "main" as const,
	base: BASE,
	orchestrator_base: ORCH,
	blog_base: "https://blog.example",
	media_base: "https://media.example",
	script: "devpad-unified" as const,
	environment: "production" as const,
	since: "2026-12-05T00:00:00.000Z",
	allowlist: ["devpad"],
	media_profile_allowlist: ["public-timeline"],
	page_files: base_page_files,
	session_token: SESSION,
	now: new Date("2026-12-05T12:00:00.000Z"),
};

const rows_of = async (
	overrides: Partial<Parameters<typeof run_checks>[0]>,
	options?: Parameters<typeof build_fetch>[0],
): Promise<CheckRow[]> => {
	const { do_fetch } = build_fetch(options ?? {});
	return run_checks({ ...base_input, fetch: do_fetch, ...overrides });
};

const failures = (rows: CheckRow[]): CheckRow[] => rows.filter((row) => !row.ok);

describe("run_checks", () => {
	test("a healthy main target: every row passes and pages carry the Session header", async () => {
		const { calls, do_fetch } = build_fetch({ pages: healthy_pages });
		const rows = await run_checks({ ...base_input, fetch: do_fetch });
		expect(failures(rows)).toStrictEqual([]);
		const page_call = calls.find((call) => call.url === `${BASE}/project/devpad/pulse`);
		expect(page_call?.headers.get("Authorization")).toBe(`Session ${SESSION}`);
	});

	test("fails on a 500 route", async () => {
		const rows = await rows_of(
			{},
			{
				pages: healthy_pages,
				page_status: (path) => (path === "/project/devpad/pulse" ? 500 : 200),
			},
		);
		const failed = failures(rows).find((row) => row.probe === "page /project/devpad/pulse");
		expect(failed?.detail).toContain("500");
	});

	test("fails on island-error inside a 200 page", async () => {
		const rows = await rows_of(
			{},
			{
				pages: { ...healthy_pages, "/project/devpad/pulse": `<html><div data-testid="island-error">boom</div></html>` },
			},
		);
		const failed = failures(rows).find((row) => row.probe === "page /project/devpad/pulse");
		expect(failed?.detail).toContain("island-error");
	});

	test("fails on render-error inside a 200 page", async () => {
		const rows = await rows_of(
			{},
			{
				pages: { ...healthy_pages, "/project/devpad/pulse": `<html><div data-testid="render-error"></div></html>` },
			},
		);
		const failed = failures(rows).find((row) => row.probe === "page /project/devpad/pulse");
		expect(failed?.detail).toContain("render-error");
	});

	test("fails on pipeline-degraded on production, skipped by design on preview", async () => {
		const degraded_pages = {
			...healthy_pages,
			"/project/devpad/pulse": `<html><div data-testid="pipeline-degraded"></div></html>`,
		};
		const production = await rows_of({}, { pages: degraded_pages });
		expect(failures(production).some((row) => row.detail.includes("pipeline-degraded"))).toBe(true);
		const preview = await rows_of({ target: "preview", environment: "preview" }, { pages: degraded_pages });
		expect(failures(preview).some((row) => row.detail.includes("pipeline-degraded"))).toBe(false);
		expect(preview.some((row) => row.probe === "pipeline-degraded" && row.ok)).toBe(true);
	});

	test("fails when the canvas home renders canvas-degraded", async () => {
		const rows = await rows_of(
			{},
			{
				pages: {
					...healthy_pages,
					"/project/devpad": `<html><div data-testid="canvas-degraded"></div></html>`,
				},
			},
		);
		const failed = failures(rows).find((row) => row.detail.includes("canvas-degraded"));
		expect(failed?.probe).toBe("page /project/devpad");
	});

	test("fails when the canvas renders zero nodes for a project the API reports tasks for", async () => {
		const rows = await rows_of(
			{},
			{
				pages: { ...healthy_pages, "/project/devpad": "<html>silently empty</html>" },
			},
		);
		const failed = failures(rows).find((row) => row.probe === "canvas devpad");
		expect(failed?.detail).toContain("0 nodes for 2 task(s)");
	});

	test("canvas probe passes when the project legitimately has no tasks", async () => {
		const rows = await rows_of({}, { pages: { ...healthy_pages, "/project/devpad": "<html>empty</html>" }, tasks: [] });
		expect(failures(rows).some((row) => row.probe === "canvas devpad")).toBe(false);
		expect(rows.find((row) => row.probe === "canvas devpad")?.detail).toContain("0 canvas node(s) for 0 task(s)");
	});

	test("canvas probe fails (never passes vacuously) when the task-count read fails", async () => {
		const rows = await rows_of({}, { pages: healthy_pages, tasks_status: 500 });
		const failed = failures(rows).find((row) => row.probe === "canvas devpad");
		expect(failed?.detail).toContain("task count read failed");
	});

	test("accepts an expected redirect and rejects an unexpected one", async () => {
		const expected = await rows_of(
			{},
			{
				pages: healthy_pages,
				page_status: (path) => (path === "/project/devpad/overview" ? 302 : 200),
			},
		);
		expect(failures(expected)).toStrictEqual([]);
		const unexpected = await rows_of(
			{ page_files: PROJECT_FILES },
			{
				pages: { "/project/devpad": healthy_pages["/project/devpad"], "/project/devpad/pulse": "<html>x</html>" },
				page_status: (path) => (path === "/project/devpad/pulse" ? 302 : 200),
			},
		);
		expect(failures(unexpected).some((row) => row.detail.includes("unexpected HTTP 302 redirect"))).toBe(true);
	});

	test("fails when an allowlisted project is not visible via the API", async () => {
		const rows = await rows_of({ allowlist: ["devpad", "chamber"] }, { pages: healthy_pages, projects_status: 404 });
		const failed = failures(rows).find((row) => row.probe === "project chamber");
		expect(failed?.detail).toContain("not visible");
	});

	test("fails on zero discovered routes", async () => {
		const rows = await rows_of({ page_files: [] }, { pages: healthy_pages });
		const failed = failures(rows).find((row) => row.probe === "page-routes");
		expect(failed?.detail).toContain("no .astro page files");
	});

	test("fails on an empty allowlist", async () => {
		const rows = await rows_of({ allowlist: [] }, { pages: healthy_pages });
		const failed = failures(rows).find((row) => row.probe === "allowlist");
		expect(failed?.detail).toContain("EMPTY");
	});

	test("prints exception samples and fails on a non-zero count", async () => {
		const rows = await rows_of(
			{},
			{
				pages: healthy_pages,
				exceptions: {
					status: 200,
					body: {
						ok: true,
						value: {
							script: "devpad-unified",
							since: base_input.since,
							exception_count: 2,
							samples: [{ ts: "2026-12-05T00:01:00.000Z", message: "TypeError: x is not a function" }],
						},
					},
				},
			},
		);
		const failed = failures(rows).find((row) => row.probe.startsWith("ops/exceptions"));
		expect(failed?.detail).toContain("2 exception(s)");
		expect(failed?.detail).toContain("TypeError: x is not a function");
	});

	test("fails on an exceptions-query error (never passes vacuously)", async () => {
		const rows = await rows_of({}, { pages: healthy_pages, exceptions: { status: 503, body: { ok: false } } });
		const failed = failures(rows).find((row) => row.probe.startsWith("ops/exceptions"));
		expect(failed?.detail).toContain("503");
	});

	test("blog or media landing failing is a failure", async () => {
		const rows = await rows_of({}, { pages: healthy_pages, blog: 502 });
		const failed = failures(rows).find((row) => row.probe === "blog landing");
		expect(failed?.detail).toContain("502");
	});

	test("orchestrator target runs only the orchestrator probes", async () => {
		const rows = await rows_of({ target: "orchestrator", script: "devpad-pipelines" }, {});
		expect(rows.map((row) => row.probe)).toStrictEqual([
			"orchestrator unauth cancel → 401",
			"orchestrator unauth reads → 401",
			"orchestrator check-session write → 403",
			"ops/exceptions script=devpad-pipelines",
		]);
	});

	test("orchestrator auth probes fail on the wrong status", async () => {
		const rows = await rows_of(
			{ target: "orchestrator", script: "devpad-pipelines" },
			{
				cancel_status: 500,
				read_status: 200,
				packages_status: 200,
			},
		);
		const failed = failures(rows);
		expect(failed.some((row) => row.probe.includes("unauth cancel"))).toBe(true);
		expect(failed.some((row) => row.probe.includes("unauth reads"))).toBe(true);
		expect(failed.some((row) => row.probe.includes("check-session write"))).toBe(true);
	});
});

describe("media profile timeline probe", () => {
	const now = new Date("2026-12-05T12:00:00.000Z");
	const probe = "media profile public-timeline timeline";
	const assess = (status: number, body: unknown): CheckRow[] =>
		assess_media_timeline({ slug: "public-timeline", status, body, now });

	test("passes on an empty-but-valid timeline (no account connected yet)", () => {
		const rows = assess(200, empty_timeline);
		expect(failures(rows)).toStrictEqual([]);
		expect(rows.find((row) => row.info === true)?.detail).toBe("0 group(s), no items yet");
	});

	test("reports group count and newest item age (across commit groups) as info", () => {
		const body = {
			meta: timeline_meta,
			data: {
				groups: [
					{
						date: "2026-12-05",
						items: [
							{
								type: "commit_group",
								repo: "f0rbit/devpad",
								branch: "main",
								date: "2026-12-05",
								commits: [commit("a", "2026-12-05T09:00:00.000Z"), commit("b", "2026-12-05T06:00:00.000Z")],
							},
						],
					},
					{ date: "2026-12-01", items: [commit("c", "2026-12-01T00:00:00.000Z")] },
				],
			},
		};
		const rows = assess(200, body);
		expect(failures(rows)).toStrictEqual([]);
		expect(rows.find((row) => row.info === true)?.detail).toBe("2 group(s), newest item 3h old");
	});

	test("fails on the legacy { groups } Timeline shape", () => {
		const legacy = { user_id: "user_1", generated_at: "2026-12-05T00:00:00.000Z", groups: [] };
		const rows = assess(200, legacy);
		expect(failures(rows)[0]?.detail).toContain("does not match ProfileTimelineResponse");
	});

	test.each([500, 404, 403, 401])("HTTP %d is fatal", (status) => {
		const rows = assess(status, { error: "x" });
		expect(failures(rows)).toStrictEqual([{ probe, ok: false, detail: `expected 200, got HTTP ${String(status)}` }]);
	});

	test("run_checks reads the allowlisted slug with the Session header and limit=5", async () => {
		const { calls, do_fetch } = build_fetch({ pages: healthy_pages });
		const rows = await run_checks({ ...base_input, fetch: do_fetch });
		expect(failures(rows)).toStrictEqual([]);
		const call = calls.find((entry) => entry.url.includes("/api/v1/profiles/public-timeline/timeline"));
		expect(call?.url).toBe(`${BASE}/api/v1/profiles/public-timeline/timeline?limit=5`);
		expect(call?.headers.get("Authorization")).toBe(`Session ${SESSION}`);
	});

	test("run_checks fails when the deployed route denies the check principal", async () => {
		const rows = await rows_of({}, { pages: healthy_pages, media_timeline: { status: 404, body: { error: "x" } } });
		expect(failures(rows).find((row) => row.probe === probe)?.detail).toContain("HTTP 404");
	});

	test("an empty media allowlist (preview) is skipped with a printed reason, never fetched", async () => {
		const { calls, do_fetch } = build_fetch({ pages: healthy_pages });
		const rows = await run_checks({
			...base_input,
			target: "preview",
			environment: "preview",
			media_profile_allowlist: [],
			fetch: do_fetch,
		});
		const skipped = rows.find((row) => row.probe === "media profile timeline");
		expect(skipped).toMatchObject({ ok: true, info: true });
		expect(skipped?.detail).toContain("skipped");
		expect(calls.some((entry) => entry.url.includes("/profiles/"))).toBe(false);
	});
});

describe("resolve_since", () => {
	const now = new Date("2026-12-05T12:00:00.000Z");

	test("defaults to now − 15m", () => {
		const result = resolve_since(now);
		expect(result.ok).toBe(true);
		if (result.ok) expect(result.value).toBe("2026-12-05T11:45:00.000Z");
	});

	test("clamps a too-old --since into the 24h window", () => {
		const result = resolve_since(now, "2026-11-20T00:00:00.000Z");
		expect(result.ok).toBe(true);
		if (result.ok) expect(new Date(result.value).getTime()).toBe(now.getTime() - 24 * 60 * 60 * 1000);
	});

	test("clamps a future --since to now", () => {
		const result = resolve_since(now, "2027-01-01T00:00:00.000Z");
		expect(result.ok).toBe(true);
		if (result.ok) expect(result.value).toBe(now.toISOString());
	});

	test("rejects an unparseable --since", () => {
		expect(resolve_since(now, "not-a-date").ok).toBe(false);
	});
});

describe("check identity wiring", () => {
	test("the suite requires a session with check:read scope (constant contract)", () => {
		expect(CHECK_SESSION_SCOPE).toBe("check:read");
	});
});
