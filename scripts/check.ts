/**
 * @module scripts/check
 *
 * Phase 3 (task 3.7): the `check` verb — the read-only deployed contract
 * suite. Fails NON-vacuously: empty allowlist, zero discovered routes, an
 * allowlisted project the principal can't see, a failed page render (500,
 * island-error, render-error, pipeline-degraded on production), a failed
 * identity exchange, or an exceptions query error / non-zero exceptions.
 *
 * Per target:
 * - main / preview (env allowlist from `check_project_allowlist`):
 *   ApiClient reads (Zod-typed project by name) succeed for every
 *   allowlisted project; every discoverable page route renders with
 *   `Authorization: Session` → 200 (or the expected redirect), contains
 *   `</html>`, and has no `island-error`/`render-error`/`canvas-degraded`;
 *   production additionally has no `pipeline-degraded` (preview is degraded by
 *   design — skipped with a printed reason); the canvas home renders at least
 *   one `data-canvas-node` whenever the API reports tasks for the project
 *   (task count read via the check session's allowlisted GET /tasks); public
 *   blog + media landings render unauthenticated; every slug in
 *   `check_media_profile_allowlist` serves a 200 `ProfileTimelineResponse`
 *   (empty is fine; an empty allowlist is skipped with a printed reason).
 * - all targets: the orchestrator 401s an unauthenticated cancel and reads, 403s a
 *   mutating `POST /packages` under the check session (denied BEFORE any
 *   write — the session scope is exactly `check:read`), and
 *   `GET /ops/exceptions?script=<target script>&since=` returns
 *   `exception_count === 0` (samples printed on any non-zero count).
 *
 * Pure core over injected fetch + page files; thin CLI shell. Exit codes:
 * 0 clean, 1 failures, 2 usage/env error. Tokens are never printed.
 */
import { err, ok, try_catch, try_catch_async, type Result } from "@f0rbit/corpus";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";
import { z } from "zod";
import { ApiClient } from "@devpad/api";
import { cloudflare_observability_output, observability_since_window_ms, wire_error } from "@devpad/schema/contracts";
import { ProfileTimelineResponseSchema, type ProfileTimelineResponse } from "@devpad/schema/media";
import { check_media_profile_allowlist, check_project_allowlist } from "../packages/worker/src/env-schema";
import { acquire_check_identity } from "./check-identity";
import { discover_page_routes, render_path, type RouteFile } from "./page-routes";
import { TARGETS, target_defaults, type FetchFn, type ScriptName, type Target } from "./smoke";

const ROOT = join(import.meta.dir, "..");
const PAGES_DIR = join(ROOT, "apps", "main", "src", "pages");

const ISLAND_ERROR = 'data-testid="island-error"';
const RENDER_ERROR = 'data-testid="render-error"';
const PIPELINE_DEGRADED = 'data-testid="pipeline-degraded"';
const CANVAS_DEGRADED = 'data-testid="canvas-degraded"';
const CANVAS_NODE_MARKER = "data-canvas-node";
const CLOSING_HTML = "</html>";

/** `info` rows are non-fatal passes the CLI prints (counts, skips) rather than hiding. */
export type CheckRow = { probe: string; ok: boolean; detail: string; info?: true };

const pass = (probe: string, detail: string): CheckRow => ({ probe, ok: true, detail });
const fail = (probe: string, detail: string): CheckRow => ({ probe, ok: false, detail });
const info = (probe: string, detail: string): CheckRow => ({ probe, ok: true, detail, info: true });

/* ─── since resolution ───────────────────────────────────────────── */

export type SinceError = { kind: "bad_since"; message: string };

/**
 * Default `since` = now − 15m. A provided value is clamped into the
 * observability window: never older than 24h (the route rejects those)
 * and never in the future.
 */
export const resolve_since = (now: Date, provided?: string): Result<string, SinceError> => {
	if (provided === undefined) return ok(new Date(now.getTime() - 15 * 60 * 1000).toISOString());
	const parsed = new Date(provided);
	if (Number.isNaN(parsed.getTime()))
		return err({ kind: "bad_since", message: `--since is not a parseable timestamp: ${provided}` });
	const clamped = Math.min(Math.max(parsed.getTime(), now.getTime() - observability_since_window_ms), now.getTime());
	if (clamped !== parsed.getTime())
		process.stdout.write(
			`check: --since clamped into the ${String(observability_since_window_ms / 60000)}min-24h window\n`,
		);
	return ok(new Date(clamped).toISOString());
};

/* ─── SSR page probes ────────────────────────────────────────────── */

/** The error pages answer with the status they render, never 200. */
const EXPECTED_PAGE_STATUS: Readonly<Partial<Record<string, number>>> = { "/404": 404, "/401": 401 };

const page_probe = async (input: {
	do_fetch: FetchFn;
	base: string;
	path: string;
	session_token: string;
	expected_redirect: boolean;
	check_degraded: boolean;
}): Promise<CheckRow> => {
	const label = `page ${input.path}`;
	const fetched = await try_catch_async(
		() =>
			input.do_fetch(`${input.base}${input.path}`, {
				redirect: "follow",
				headers: { Authorization: `Session ${input.session_token}` },
			}),
		(): Response | null => null,
	);
	if (!fetched.ok) return fail(label, "no response (network error)");
	const response = fetched.value;
	if (response.status >= 300 && response.status < 400) {
		if (!input.expected_redirect) return fail(label, `unexpected HTTP ${String(response.status)} redirect`);
		return pass(label, "expected redirect");
	}
	const expected_status = EXPECTED_PAGE_STATUS[input.path] ?? 200;
	if (response.status !== expected_status) return fail(label, `HTTP ${String(response.status)}`);
	const body = await try_catch_async(
		() => response.text(),
		(): string | null => null,
	);
	if (!body.ok) return fail(label, "could not read response body");
	if (!body.value.includes(CLOSING_HTML)) return fail(label, "not a complete HTML page (no </html>)");
	if (body.value.includes(ISLAND_ERROR)) return fail(label, "rendered with island-error");
	if (body.value.includes(RENDER_ERROR)) return fail(label, "rendered with render-error");
	if (body.value.includes(CANVAS_DEGRADED))
		return fail(label, "rendered with canvas-degraded (project graph unavailable)");
	if (input.check_degraded && body.value.includes(PIPELINE_DEGRADED))
		return fail(label, "rendered with pipeline-degraded (proxy unreachable on production)");
	return pass(label, "renders clean");
};

/* ─── orchestrator auth probes ───────────────────────────────────── */

// NOTE: the ORCHESTRATOR authenticates sessions via `Authorization: Bearer
// <jwt>` (packages/pipelines/src/auth.ts) — the `Session <token>` scheme is
// the MAIN worker's check principal only (check-principal.ts).

const probe_unauthorized_cancel = async (do_fetch: FetchFn, orchestrator_base: string): Promise<CheckRow> => {
	const probe = "orchestrator unauth cancel → 401";
	const fetched = await try_catch_async(
		() =>
			do_fetch(`${orchestrator_base}/runs/check-probe/cancel`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({}),
			}),
		(): Response | null => null,
	);
	if (!fetched.ok) return fail(probe, "no response (network error)");
	if (fetched.value.status !== 401) return fail(probe, `expected 401, got HTTP ${String(fetched.value.status)}`);
	return pass(probe, "unauthenticated cancel denied");
};

const UNAUTH_READ_PATHS = [
	"/runs",
	"/runs/check-probe",
	"/runs/check-probe/events",
	"/packages",
	"/packages/check-probe",
	"/grants?package_id=check-probe",
] as const;

const probe_unauthorized_reads = async (do_fetch: FetchFn, orchestrator_base: string): Promise<CheckRow> => {
	const probe = "orchestrator unauth reads → 401";
	for (const path of UNAUTH_READ_PATHS) {
		const fetched = await try_catch_async(
			() => do_fetch(`${orchestrator_base}${path}`),
			(): Response | null => null,
		);
		if (!fetched.ok) return fail(probe, `${path}: no response (network error)`);
		if (fetched.value.status !== 401)
			return fail(probe, `${path}: expected 401, got HTTP ${String(fetched.value.status)}`);
	}
	return pass(probe, "unauthenticated reads denied");
};

/**
 * A `check:read` session must be denied on a mutating route. `POST
 * /packages` parses the (valid) body first, then runs the scope check —
 * the deny happens BEFORE `create_package`, so the probe never writes.
 */
const probe_session_write_denied = async (
	do_fetch: FetchFn,
	orchestrator_base: string,
	session_token: string,
): Promise<CheckRow> => {
	const probe = "orchestrator check-session write → 403";
	const fetched = await try_catch_async(
		() =>
			do_fetch(`${orchestrator_base}/packages`, {
				method: "POST",
				headers: { Authorization: `Bearer ${session_token}`, "content-type": "application/json" },
				body: JSON.stringify({ id: "check-write-probe", name: "check write probe", owner_id: "check" }),
			}),
		(): Response | null => null,
	);
	if (!fetched.ok) return fail(probe, "no response (network error)");
	if (fetched.value.status !== 403) return fail(probe, `expected 403, got HTTP ${String(fetched.value.status)}`);
	return pass(probe, "check principal denied on a mutating route");
};

/* ─── ops/exceptions probe ───────────────────────────────────────── */

const exceptions_envelope = z.union([
	z.object({ ok: z.literal(true), value: cloudflare_observability_output }),
	wire_error,
]);

const probe_exceptions = async (input: {
	do_fetch: FetchFn;
	orchestrator_base: string;
	script: ScriptName;
	since: string;
	session_token: string;
}): Promise<CheckRow> => {
	const probe = `ops/exceptions script=${input.script}`;
	const url = `${input.orchestrator_base}/ops/exceptions?script=${input.script}&since=${encodeURIComponent(input.since)}`;
	const fetched = await try_catch_async(
		() =>
			input.do_fetch(url, {
				headers: { Authorization: `Bearer ${input.session_token}`, accept: "application/json" },
			}),
		(): Response | null => null,
	);
	if (!fetched.ok) return fail(probe, "no response (network error)");
	if (fetched.value.status !== 200)
		return fail(probe, `exceptions query failed with HTTP ${String(fetched.value.status)}`);
	const body = await try_catch_async(
		async (): Promise<unknown> => {
			const parsed: unknown = await fetched.value.json();
			return parsed;
		},
		(): unknown => null,
	);
	if (!body.ok) return fail(probe, "exceptions query returned a non-JSON body");
	const parsed = exceptions_envelope.safeParse(body.value);
	if (!parsed.success) return fail(probe, "exceptions response does not match the observability contract");
	if (!parsed.data.ok) {
		const message = parsed.data.error.message ?? "";
		return fail(probe, `exceptions query error: ${parsed.data.error.code}${message === "" ? "" : ` — ${message}`}`);
	}
	if (parsed.data.value.exception_count > 0) {
		const samples = parsed.data.value.samples.map((sample) => `${sample.ts} ${sample.message}`).join(" | ");
		return fail(probe, `${String(parsed.data.value.exception_count)} exception(s) since ${input.since}: ${samples}`);
	}
	return pass(probe, `0 exceptions since ${input.since}`);
};

/* ─── media profile timeline probe ───────────────────────────────── */

const MEDIA_TIMELINE_LIMIT = 5;

const item_timestamps = (response: ProfileTimelineResponse): string[] =>
	response.data.groups.flatMap((group) =>
		group.items.flatMap((item) =>
			"commits" in item ? item.commits.map((commit) => commit.timestamp) : [item.timestamp],
		),
	);

const age_of = (newest_ms: number, now: Date): string => {
	const hours = Math.max(0, Math.floor((now.getTime() - newest_ms) / (60 * 60 * 1000)));
	return hours < 48 ? `${String(hours)}h` : `${String(Math.floor(hours / 24))}d`;
};

/**
 * Pure assertion over one profile-timeline response. Anything but 200 is
 * fatal — including 403/404: the check-principal allowlist change ships in
 * the SAME release as this probe, so a deny means the deploy is wrong, not
 * that the probe is early. A body that isn't `ProfileTimelineResponse` (e.g.
 * the legacy `{ groups }` `Timeline` shape) is fatal. An empty-but-valid
 * timeline passes; group count and newest-item age are info only.
 */
export const assess_media_timeline = (input: {
	slug: string;
	status: number;
	body: unknown;
	now: Date;
}): CheckRow[] => {
	const probe = `media profile ${input.slug} timeline`;
	if (input.status !== 200) return [fail(probe, `expected 200, got HTTP ${String(input.status)}`)];
	const parsed = ProfileTimelineResponseSchema.safeParse(input.body);
	if (!parsed.success) {
		const paths = parsed.error.issues.map((issue) => issue.path.join(".") || "<root>").join(", ");
		return [fail(probe, `body does not match ProfileTimelineResponse (issues at: ${paths})`)];
	}
	const groups = parsed.data.data.groups.length;
	const newest = Math.max(...item_timestamps(parsed.data).map((ts) => new Date(ts).getTime()));
	const age = Number.isFinite(newest) ? `newest item ${age_of(newest, input.now)} old` : "no items yet";
	return [
		pass(probe, "matches ProfileTimelineResponse"),
		info(`${probe} contents`, `${String(groups)} group(s), ${age}`),
	];
};

const probe_media_timeline = async (input: {
	do_fetch: FetchFn;
	base: string;
	slug: string;
	session_token: string;
	now: Date;
}): Promise<CheckRow[]> => {
	const probe = `media profile ${input.slug} timeline`;
	const url = `${input.base}/api/v1/profiles/${encodeURIComponent(input.slug)}/timeline?limit=${String(MEDIA_TIMELINE_LIMIT)}`;
	const fetched = await try_catch_async(
		() =>
			input.do_fetch(url, {
				headers: { Authorization: `Session ${input.session_token}`, accept: "application/json" },
			}),
		(): Response | null => null,
	);
	if (!fetched.ok) return [fail(probe, "no response (network error)")];
	if (fetched.value.status !== 200)
		return assess_media_timeline({ slug: input.slug, status: fetched.value.status, body: null, now: input.now });
	const body = await try_catch_async(
		async (): Promise<unknown> => {
			const parsed: unknown = await fetched.value.json();
			return parsed;
		},
		(): unknown => null,
	);
	if (!body.ok) return [fail(probe, "returned a non-JSON body")];
	return assess_media_timeline({ slug: input.slug, status: 200, body: body.value, now: input.now });
};

/* ─── main/preview surface ───────────────────────────────────────── */

const client_for = (base: string, session_token: string, do_fetch: FetchFn): ApiClient =>
	new ApiClient({
		base_url: `${base}/api/v1`,
		default_headers: { Authorization: `Session ${session_token}` },
		credentials: "omit",
		custom_fetch: do_fetch,
	});

const project_probe = async (input: {
	do_fetch: FetchFn;
	base: string;
	session_token: string;
	project_name: string;
}): Promise<CheckRow[]> => {
	const probe = `project ${input.project_name}`;
	const client = client_for(input.base, input.session_token, input.do_fetch);
	const result = await client.projects.getByName(input.project_name);
	if (!result.ok) return [fail(probe, `allowlisted project not visible via the API: ${result.error.message}`)];
	const rows: CheckRow[] = [pass(probe, `visible (id ${result.value.id})`)];

	// Canvas-home contract: a project the API reports tasks for must render
	// them as canvas nodes — the empty-canvas failure mode (HTTP 200 + zero
	// nodes) is what the graph read silently produced when it broke.
	const canvas_label = `canvas ${input.project_name}`;
	const tasks_result = await client.tasks.getByProject(result.value.id);
	if (!tasks_result.ok)
		return [
			...rows,
			fail(
				canvas_label,
				`task count read failed (GET /tasks, ${tasks_result.error.code ?? "unknown error"}) — cannot verify the canvas is not silently empty`,
			),
		];
	const task_count = tasks_result.value.length;
	const canvas_fetched = await try_catch_async(
		() =>
			input.do_fetch(`${input.base}/project/${input.project_name}`, {
				redirect: "follow",
				headers: { Authorization: `Session ${input.session_token}` },
			}),
		(): Response | null => null,
	);
	if (!canvas_fetched.ok || canvas_fetched.value.status !== 200)
		return [...rows, fail(canvas_label, "canvas home did not render 200 (the page probe covers the status)")];
	const canvas_body = await try_catch_async(
		() => canvas_fetched.value.text(),
		(): string | null => null,
	);
	if (!canvas_body.ok) return [...rows, fail(canvas_label, "could not read the canvas home body")];
	const node_count = canvas_body.value.split(CANVAS_NODE_MARKER).length - 1;
	if (node_count === 0 && task_count > 0)
		return [
			...rows,
			fail(
				canvas_label,
				`canvas rendered 0 nodes for ${String(task_count)} task(s) the API reports — silently-empty canvas`,
			),
		];
	return [...rows, pass(canvas_label, `${String(node_count)} canvas node(s) for ${String(task_count)} task(s)`)];
};

const public_page_probe = async (do_fetch: FetchFn, base: string, label: string): Promise<CheckRow> => {
	const fetched = await try_catch_async(
		() => do_fetch(`${base}/`, { redirect: "follow" }),
		(): Response | null => null,
	);
	if (!fetched.ok) return fail(label, "no response (network error)");
	if (fetched.value.status !== 200) return fail(label, `HTTP ${String(fetched.value.status)}`);
	const body = await try_catch_async(
		() => fetched.value.text(),
		(): string | null => null,
	);
	if (!body.ok || !body.value.includes(CLOSING_HTML)) return fail(label, "not a complete HTML page (no </html>)");
	return pass(label, "public landing renders unauthenticated");
};

/**
 * Run the whole contract suite for one target. Every probe runs so one
 * invocation reports the full damage; exit-worthiness is
 * `rows.some(!ok)`.
 */
export const run_checks = async (input: {
	target: Target;
	base: string;
	orchestrator_base: string;
	blog_base: string;
	media_base: string;
	script: ScriptName;
	environment: "production" | "preview";
	since: string;
	allowlist: readonly string[];
	media_profile_allowlist: readonly string[];
	page_files: readonly RouteFile[];
	session_token: string;
	fetch?: FetchFn;
	now: Date;
}): Promise<CheckRow[]> => {
	const do_fetch = input.fetch ?? fetch;
	const rows: CheckRow[] = [];
	const is_surface_target = input.target !== "orchestrator";

	if (is_surface_target) {
		if (input.allowlist.length === 0)
			rows.push(
				fail("allowlist", "the project allowlist for this environment is EMPTY — the check would verify nothing"),
			);
		const discovered = discover_page_routes(input.page_files);
		if (!discovered.ok) rows.push(fail("page-routes", discovered.error.message));
		else {
			rows.push(
				pass(
					"page-routes",
					`${String(discovered.value.routes.length)} route(s) to render, ${String(discovered.value.skipped.length)} skipped`,
				),
			);
			for (const name of input.allowlist) {
				rows.push(
					...(await project_probe({
						do_fetch,
						base: input.base,
						session_token: input.session_token,
						project_name: name,
					})),
				);
				for (const route of discovered.value.routes.filter((entry) => entry.kind === "project"))
					rows.push(
						await page_probe({
							do_fetch,
							base: input.base,
							path: render_path(route, name),
							session_token: input.session_token,
							expected_redirect: route.expected_redirect,
							check_degraded: input.environment === "production",
						}),
					);
			}
			for (const route of discovered.value.routes.filter((entry) => entry.kind === "static"))
				rows.push(
					await page_probe({
						do_fetch,
						base: input.base,
						path: route.template,
						session_token: input.session_token,
						expected_redirect: route.expected_redirect,
						check_degraded: input.environment === "production",
					}),
				);
		}
		if (input.environment === "preview")
			rows.push(
				pass(
					"pipeline-degraded",
					"skipped on preview BY DESIGN: the pipelines proxy is unconfigured there (no admin bearer), so the degraded banner is expected",
				),
			);
		if (input.media_profile_allowlist.length === 0)
			rows.push(
				info(
					"media profile timeline",
					`skipped: the media profile allowlist for ${input.environment} is empty BY DESIGN (no media profile is check-readable there)`,
				),
			);
		for (const slug of input.media_profile_allowlist)
			rows.push(
				...(await probe_media_timeline({
					do_fetch,
					base: input.base,
					slug,
					session_token: input.session_token,
					now: input.now,
				})),
			);
		rows.push(await public_page_probe(do_fetch, input.blog_base, "blog landing"));
		rows.push(await public_page_probe(do_fetch, input.media_base, "media landing"));
	}

	rows.push(await probe_unauthorized_cancel(do_fetch, input.orchestrator_base));
	rows.push(await probe_unauthorized_reads(do_fetch, input.orchestrator_base));
	rows.push(await probe_session_write_denied(do_fetch, input.orchestrator_base, input.session_token));
	rows.push(
		await probe_exceptions({
			do_fetch,
			orchestrator_base: input.orchestrator_base,
			script: input.script,
			since: input.since,
			session_token: input.session_token,
		}),
	);
	return rows;
};

/* ─── CLI shell ──────────────────────────────────────────────────── */

const usage = `usage:
  bun scripts/check.ts --target main|preview|orchestrator [--since <iso>] [--base <url>] [--blog-base <url>] [--media-base <url>] [--orchestrator-base <url>]

--since defaults to now-15m and is clamped into the 24h observability window.
--base et al override the canonical hosts for local testing (blog/media default to the target's canonical hosts).`;

type Command = {
	target: Target;
	since?: string;
	base?: string;
	blog_base?: string;
	media_base?: string;
	orchestrator_base?: string;
};

const parse_args = (argv: readonly string[]): Result<Command, string> => {
	const command: Command = { target: "main" };
	for (let i = 0; i < argv.length; i += 1) {
		const flag = argv[i];
		const value = argv.at(i + 1);
		if (flag === "--target") {
			if (value === undefined || !TARGETS.includes(value)) return err("--target must be main|preview|orchestrator");
			command.target = value;
			i += 1;
			continue;
		}
		if (flag === "--since") {
			if (value === undefined) return err("--since requires a value");
			command.since = value;
			i += 1;
			continue;
		}
		if (flag === "--base") {
			if (value === undefined) return err("--base requires a value");
			command.base = value;
			i += 1;
			continue;
		}
		if (flag === "--blog-base") {
			if (value === undefined) return err("--blog-base requires a value");
			command.blog_base = value;
			i += 1;
			continue;
		}
		if (flag === "--media-base") {
			if (value === undefined) return err("--media-base requires a value");
			command.media_base = value;
			i += 1;
			continue;
		}
		if (flag === "--orchestrator-base") {
			if (value === undefined) return err("--orchestrator-base requires a value");
			command.orchestrator_base = value;
			i += 1;
			continue;
		}
		return err(`unknown argument: ${flag}\n${usage}`);
	}
	return ok(command);
};

const read_page_files = (): RouteFile[] => {
	const glob = new Glob("**/*.astro");
	const files: RouteFile[] = [];
	for (const relative of glob.scanSync({ cwd: PAGES_DIR, onlyFiles: true })) {
		const content = try_catch(
			() => readFileSync(join(PAGES_DIR, relative), "utf8"),
			() => null,
		);
		if (content.ok) files.push({ path: relative, content: content.value });
		else process.stderr.write(`check: skipped unreadable page file ${relative}\n`);
	}
	return files;
};

const environment_of = (target: Target): "production" | "preview" => (target === "preview" ? "preview" : "production");

const host_bases = (target: Target): { blog: string; media: string } =>
	target === "preview"
		? { blog: "https://blog.staging.devpad.tools", media: "https://media.staging.devpad.tools" }
		: { blog: "https://blog.devpad.tools", media: "https://media.devpad.tools" };

const write_line = (line: string): void => {
	process.stdout.write(`${line}\n`);
};

const run_cli = async (argv: readonly string[]): Promise<number> => {
	const command = parse_args(argv);
	if (!command.ok) {
		process.stderr.write(`check: ${command.error}\n`);
		return 2;
	}
	const target = command.value.target;
	const defaults = target_defaults[target];
	const orchestrator_base = command.value.orchestrator_base ?? target_defaults.orchestrator.base;
	const bases = host_bases(target);
	const environment = environment_of(target);

	const identity = await acquire_check_identity({
		orchestrator_base,
		package_id: "devpad",
		env: {
			ci_token_url: process.env.ACTIONS_ID_TOKEN_REQUEST_URL || undefined,
			ci_token: process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN || undefined,
			pipelines_token: process.env.PIPELINES_TOKEN || undefined,
		},
	});
	if (!identity.ok) {
		process.stderr.write(`check: ${identity.error.kind}: ${identity.error.message}\n`);
		return 1;
	}
	write_line(
		`identity: ${identity.value.source} session, scope [${identity.value.scope.join(", ")}], expires ${identity.value.expires_at}`,
	);

	const now = new Date();
	const since = resolve_since(now, command.value.since);
	if (!since.ok) {
		process.stderr.write(`check: ${since.error.message}\n`);
		return 2;
	}

	const discovered = discover_page_routes(read_page_files());
	if (discovered.ok) for (const skip of discovered.value.skipped) write_line(`SKIP ${skip.template}: ${skip.reason}`);

	const rows = await run_checks({
		target,
		base: command.value.base ?? defaults.base,
		orchestrator_base,
		blog_base: command.value.blog_base ?? bases.blog,
		media_base: command.value.media_base ?? bases.media,
		script: defaults.script,
		environment,
		since: since.value,
		allowlist: check_project_allowlist[environment],
		media_profile_allowlist: check_media_profile_allowlist[environment],
		page_files: read_page_files(),
		session_token: identity.value.session_token,
		now,
	});

	for (const row of rows.filter((entry) => entry.info === true)) write_line(`INFO ${row.probe}: ${row.detail}`);
	const failures = rows.filter((row) => !row.ok);
	for (const row of failures) write_line(`FAIL ${row.probe}: ${row.detail}`);
	write_line(`— check ${target}: ${String(rows.length - failures.length)} ok / ${String(failures.length)} failed —`);
	return failures.length > 0 ? 1 : 0;
};

if (import.meta.main) {
	process.exitCode = await run_cli(process.argv.slice(2));
}
