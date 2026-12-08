/**
 * Screenshot census over the BUILT unified bundle (ui-system, task 0.1).
 *
 * Boots and seeds exactly the render crawl's environment
 * (`tests/render/routes.ts`), resolves every crawled URL (following the same
 * `Astro.redirect` hops the crawl follows, never into `/api/*`), then drives
 * Playwright Chromium over each page × theme × viewport and writes
 *
 *   .census/<stamp>/<app>__<route-slug>__<theme>[__mobile].png
 *   .census/<stamp>/census.json
 *
 * `--check` additionally asserts (exit 1 on any problem): no mobile page is
 * wider than the viewport (`scrollWidth > 391`) unless it is listed in
 * `overflow-allowlist.json`; no allowlist entry is stale; no
 * `island-error` / `render-error` testid; no console error; the crawl's
 * expected status. `--check` always shoots mobile in both themes.
 *
 * Hermetic: bun's fetch is wrapped by the network guard, and the browser's
 * requests to anything but loopback / `*.localhost` / `*.invalid` are
 * aborted (and recorded).
 *
 * Usage: `bun run census -- [--theme light|dark|both] [--mobile] [--check]`
 * (builds both bundles first; `census:run` / `census:check:run` skip the build).
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, normalize, sep } from "node:path";
import { parseArgs } from "node:util";
import { err, ok, type Result } from "@f0rbit/corpus";
import { type Browser, type BrowserContext, chromium, devices } from "playwright";
import { z } from "zod";
import {
	type AppName,
	APPS,
	boot_render_env,
	contexts_for,
	discover,
	EXPECTED_STATUS,
	origin_for,
	plan,
	render,
	SESSION_COOKIE_NAME,
	SESSION_COOKIE_VALUE,
	SKIPS,
} from "../render/routes";
import { dispose_runtime_cache, ROOT, type WorkerdHandle } from "../runtime/workerd";
import { blocked_host, install_network_guard } from "../shared/network-guard";
import { set_test_db } from "../shared/test-db";

const RENDER_TIMEOUT_MS = 20_000;
const NAVIGATION_TIMEOUT_MS = 30_000;
const SETTLE_TIMEOUT_MS = 5_000;
const MAX_REDIRECT_HOPS = 3;
const CONCURRENCY = 4;
/** iPhone 12–15 CSS width + 1px of rounding slack. */
const MOBILE_MAX_SCROLL_WIDTH = 391;
const DESKTOP_VIEWPORT = { width: 1280, height: 800 };
const ERROR_TESTIDS = ["island-error", "render-error"] as const;
const ALLOWLIST_PATH = join(import.meta.dir, "overflow-allowlist.json");
const ASSETS_DIR = join(ROOT, "dist");

// ─── args ────────────────────────────────────────────────────────────

type Theme = "light" | "dark";

const args_schema = z.object({
	theme: z.enum(["light", "dark", "both"]).default("light"),
	mobile: z.boolean().default(false),
	check: z.boolean().default(false),
});

type CensusArgs = { themes: Theme[]; mobile: boolean; check: boolean };

const parse_args = (argv: string[]): Result<CensusArgs, string> => {
	const raw = parseArgs({
		args: argv,
		options: { theme: { type: "string" }, mobile: { type: "boolean" }, check: { type: "boolean" } },
		allowPositionals: false,
		strict: false,
	});
	const parsed = args_schema.safeParse(raw.values);
	if (!parsed.success) return err(`census: bad arguments — ${parsed.error.message}`);
	const { theme, mobile, check } = parsed.data;
	if (check) return ok({ themes: ["light", "dark"], mobile: true, check });
	return ok({ themes: theme === "both" ? ["light", "dark"] : [theme], mobile, check });
};

// ─── targets: the crawl's URLs, redirects resolved ───────────────────

type Target = {
	app: AppName;
	template: string;
	context: string;
	/** The crawl's planned path (pre-redirect). */
	path: string;
	/** The page actually shot (after same-origin `Astro.redirect` hops). */
	url: string;
	/** `<app>:<pathname+search>` of `url` — the allowlist key. */
	key: string;
	expected_status: number;
};

type Skipped = { app: AppName; template: string; path: string; reason: string };

const key_of = (app: AppName, url: string): string => {
	const parsed = new URL(url);
	return `${app}:${parsed.pathname}${parsed.search}`;
};

/** Follow the crawl's redirect rule: same-origin page targets only; an `/api/*` target is not a page (logout drops the session). */
const resolve_url = async (origin: string, path: string): Promise<Result<string, string>> => {
	let url = `${origin}${path}`;
	for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
		const rendered = await render(url, RENDER_TIMEOUT_MS);
		if (!rendered.ok) return rendered;
		const page = rendered.value;
		if (page.status < 300 || page.status >= 400) return ok(url);
		if (page.location === null) return err(`${String(page.status)} without a Location header`);
		const target = new URL(page.location, url);
		if (target.origin !== origin) return err(`redirects off-origin to ${target.href}`);
		if (target.pathname.startsWith("/api/")) return err(`redirects to an API route (${target.pathname})`);
		url = target.href;
	}
	return err(`more than ${String(MAX_REDIRECT_HOPS)} redirect hops`);
};

const collect_targets = async (
	main: WorkerdHandle,
	contexts: ReturnType<typeof contexts_for>,
): Promise<Result<{ targets: Target[]; skipped: Skipped[] }, string[]>> => {
	const targets: Target[] = [];
	const skipped: Skipped[] = [];
	const failures: string[] = [];
	const seen = new Set<string>();
	for (const app of APPS) {
		const templates = discover(app);
		if (!templates.ok) {
			failures.push(`${app}: ${templates.error}`);
			continue;
		}
		const origin = origin_for(app, main);
		for (const template of templates.value) {
			const skip = SKIPS[`${app}:${template.template}`];
			if (skip !== undefined) {
				skipped.push({ app, template: template.template, path: template.template, reason: skip });
				continue;
			}
			const planned = plan(template, contexts);
			if (!planned.ok) {
				failures.push(`${app}:${template.template}: no fixture context fills ${planned.error.join(", ")}`);
				continue;
			}
			for (const entry of planned.value) {
				const resolved = await resolve_url(origin, entry.path);
				if (!resolved.ok) {
					skipped.push({ app, template: template.template, path: entry.path, reason: resolved.error });
					continue;
				}
				const key = key_of(app, resolved.value);
				if (seen.has(key)) continue;
				seen.add(key);
				const redirected = resolved.value !== `${origin}${entry.path}`;
				targets.push({
					app,
					template: template.template,
					context: entry.context.name,
					path: entry.path,
					url: resolved.value,
					key,
					expected_status: redirected ? 200 : (EXPECTED_STATUS[`${app}:${template.template}`] ?? 200),
				});
			}
		}
	}
	return failures.length > 0 ? err(failures) : ok({ targets, skipped });
};

// ─── shooting ────────────────────────────────────────────────────────

/**
 * Production serves `[assets] directory = "dist"` BEFORE the Worker runs; the
 * workerd harness has no assets emulation (the crawl only fetches documents),
 * so a browser's `/_astro/*` request would reach the Astro handler and 500.
 * The census serves those files from the build output instead — the same
 * assets-first rule, applied at the browser boundary. The Worker bundles
 * themselves are never served.
 */
const asset_file = (url: string): string | null => {
	const { pathname } = new URL(url);
	const file = normalize(join(ASSETS_DIR, decodeURIComponent(pathname)));
	if (!file.startsWith(`${ASSETS_DIR}${sep}`)) return null;
	const relative = file.slice(ASSETS_DIR.length + 1);
	if (relative === "_worker.js" || relative === "_routes.json" || /^_[a-z]+-worker(\/|$)/.test(relative)) return null;
	return existsSync(file) && statSync(file).isFile() ? file : null;
};

type Shot = {
	app: AppName;
	template: string;
	context: string;
	url: string;
	key: string;
	theme: Theme;
	mobile: boolean;
	file: string;
	status: number | null;
	expected_status: number;
	scroll_width: number;
	viewport_width: number;
	console_errors: string[];
	error_testids: string[];
	blocked_requests: string[];
	/** The network went idle within the settle window (false = shot taken while still fetching). */
	network_idle: boolean;
	failure: string | null;
};

const slug_of = (key: string): string => {
	const path = key.slice(key.indexOf(":") + 1);
	const slug = path
		.replace(/[^a-zA-Z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.toLowerCase();
	return slug === "" ? "index" : slug;
};

const file_for = (target: Target, theme: Theme, mobile: boolean): string =>
	`${target.app}__${slug_of(target.key)}__${theme}${mobile ? "__mobile" : ""}.png`;

const describe_error = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const settle = <T>(promise: Promise<T>): Promise<Result<T, string>> =>
	promise.then(
		(value) => ok(value),
		(error: unknown) => err(describe_error(error)),
	);

const new_context = async (browser: Browser, main: WorkerdHandle, mobile: boolean): Promise<BrowserContext> => {
	const context = await browser.newContext(
		mobile ? { ...devices["iPhone 13"], deviceScaleFactor: 2 } : { viewport: DESKTOP_VIEWPORT },
	);
	await context.addCookies(
		APPS.map((app) => ({ name: SESSION_COOKIE_NAME, value: SESSION_COOKIE_VALUE, url: origin_for(app, main) })),
	);
	return context;
};

const shoot = async (
	context: BrowserContext,
	target: Target,
	theme: Theme,
	mobile: boolean,
	out_dir: string,
): Promise<Shot> => {
	const file = file_for(target, theme, mobile);
	const page = await context.newPage();
	const console_errors: string[] = [];
	const blocked_requests: string[] = [];
	const failed_resources: { url: string; text: string }[] = [];
	page.on("console", (message) => {
		if (message.type() !== "error") return;
		const source = message.location().url;
		if (message.text().startsWith("Failed to load resource:") && source !== "")
			failed_resources.push({ url: source, text: message.text() });
		else console_errors.push(message.text());
	});
	page.on("pageerror", (error) => {
		console_errors.push(`pageerror: ${error.message}`);
	});
	await page.route("**/*", async (route) => {
		const url = route.request().url();
		if (blocked_host(url) === null) {
			const asset = asset_file(url);
			return asset === null ? route.continue() : route.fulfill({ path: asset });
		}
		blocked_requests.push(url);
		return route.abort("blockedbyclient");
	});
	await page.emulateMedia({ colorScheme: theme });

	const base: Omit<Shot, "status" | "scroll_width" | "viewport_width" | "network_idle" | "failure"> = {
		app: target.app,
		template: target.template,
		context: target.context,
		url: target.url,
		key: target.key,
		theme,
		mobile,
		file,
		expected_status: target.expected_status,
		console_errors,
		error_testids: [],
		blocked_requests,
	};
	const response = await settle(page.goto(target.url, { waitUntil: "load", timeout: NAVIGATION_TIMEOUT_MS }));
	if (!response.ok) {
		await page.close();
		return { ...base, status: null, scroll_width: 0, viewport_width: 0, network_idle: false, failure: response.error };
	}
	// Islands hydrate and fetch after `load`; the built bundle has no HMR socket, so idle is reachable.
	const idle = await settle(page.waitForLoadState("networkidle", { timeout: SETTLE_TIMEOUT_MS }));
	const measured = await page.evaluate(
		(testids) => ({
			scroll_width: document.documentElement.scrollWidth,
			viewport_width: window.innerWidth,
			error_testids: testids.filter((testid) => document.querySelector(`[data-testid="${testid}"]`) !== null),
		}),
		[...ERROR_TESTIDS],
	);
	const shot = await settle(page.screenshot({ path: join(out_dir, file), fullPage: true }));
	const status = response.value?.status() ?? null;
	// A resource failing to load is an error, except the two the census causes or expects:
	// a request it aborted itself (hermetic) and the document answering its expected non-200 status.
	for (const failed of failed_resources) {
		if (blocked_requests.includes(failed.url)) continue;
		if (failed.url === page.url() && status === target.expected_status) continue;
		console_errors.push(`${failed.text} (${failed.url})`);
	}
	await page.close();
	return {
		...base,
		status,
		scroll_width: measured.scroll_width,
		network_idle: idle.ok,
		viewport_width: measured.viewport_width,
		error_testids: measured.error_testids,
		failure: shot.ok ? null : `screenshot failed: ${shot.error}`,
	};
};

/** Run `task` over `items` with at most `limit` in flight, keeping input order. */
const pool = async <T, R>(items: readonly T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> => {
	const results: R[] = [];
	let next = 0;
	const worker = async (): Promise<void> => {
		while (next < items.length) {
			const index = next++;
			results[index] = await task(items[index]);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
	return results;
};

// ─── check ───────────────────────────────────────────────────────────

/** `<app>:<pathname+search>` → why it overflows on mobile (reason is documentation, not logic). */
const allowlist_schema = z.record(z.string(), z.string().min(1));

const read_allowlist = (): Result<Record<string, string>, string> => {
	const parsed = allowlist_schema.safeParse(JSON.parse(readFileSync(ALLOWLIST_PATH, "utf-8")));
	return parsed.success ? ok(parsed.data) : err(`overflow-allowlist.json: ${parsed.error.message}`);
};

const overflows = (shot: Shot): boolean => shot.mobile && shot.scroll_width > MOBILE_MAX_SCROLL_WIDTH;

const check_problems = (shots: readonly Shot[], allowlist: Readonly<Record<string, string>>): string[] => {
	const problems: string[] = [];
	for (const shot of shots) {
		const label = `${shot.file} (${shot.url})`;
		if (shot.failure !== null) problems.push(`${label}: ${shot.failure}`);
		if (shot.status !== shot.expected_status)
			problems.push(`${label}: status ${String(shot.status)}, expected ${String(shot.expected_status)}`);
		for (const testid of shot.error_testids) problems.push(`${label}: renders data-testid="${testid}"`);
		for (const message of shot.console_errors) problems.push(`${label}: console error — ${message}`);
		if (overflows(shot) && !Object.hasOwn(allowlist, shot.key))
			problems.push(
				`${label}: mobile scrollWidth ${String(shot.scroll_width)} > ${String(MOBILE_MAX_SCROLL_WIDTH)} (not in overflow-allowlist.json as "${shot.key}")`,
			);
	}
	const overflowing = new Set(shots.filter(overflows).map((shot) => shot.key));
	for (const key of Object.keys(allowlist))
		if (!overflowing.has(key))
			problems.push(`overflow-allowlist.json: stale entry "${key}" — no longer overflows on mobile (remove it)`);
	return problems;
};

// ─── main ────────────────────────────────────────────────────────────

const stamp = (): string => new Date().toISOString().replace(/[:.]/g, "-");

const run = async (args: CensusArgs, booted: WorkerdHandle[]): Promise<number> => {
	const started = performance.now();
	const allowlist = args.check ? read_allowlist() : ok({});
	if (!allowlist.ok) {
		process.stderr.write(`${allowlist.error}\n`);
		return 1;
	}

	const env = await boot_render_env((handle) => {
		booted.push(handle);
	});
	const collected = await collect_targets(env.main, contexts_for(env.seeded));
	if (!collected.ok) {
		process.stderr.write(`census: route planning failed\n${collected.error.map((line) => `  ${line}\n`).join("")}`);
		return 1;
	}
	const { targets, skipped } = collected.value;
	for (const skip of skipped)
		process.stderr.write(`census: SKIP ${skip.app}:${skip.path} [${skip.template}] — ${skip.reason}\n`);

	const out_dir = join(ROOT, ".census", stamp());
	mkdirSync(out_dir, { recursive: true });
	const variants = args.themes.flatMap((theme) =>
		(args.mobile ? [false, true] : [false]).map((mobile) => ({ theme, mobile })),
	);

	const browser = await chromium.launch();
	const shots: Shot[] = [];
	for (const variant of variants) {
		const context = await new_context(browser, env.main, variant.mobile);
		shots.push(
			...(await pool(targets, CONCURRENCY, (target) => shoot(context, target, variant.theme, variant.mobile, out_dir))),
		);
		await context.close();
	}
	await browser.close();

	const problems = args.check ? check_problems(shots, allowlist.value) : [];
	const overflowing = [...new Set(shots.filter(overflows).map((shot) => shot.key))];
	writeFileSync(
		join(out_dir, "census.json"),
		`${JSON.stringify({ args, out_dir, targets: targets.length, skipped, overflowing, problems, shots }, null, "\t")}\n`,
	);

	for (const app of APPS) {
		const count = targets.filter((target) => target.app === app).length;
		process.stderr.write(`census: ${app} — ${String(count)} URLs\n`);
	}
	const seconds = ((performance.now() - started) / 1000).toFixed(1);
	process.stderr.write(
		`census: ${String(shots.length)} shots (${String(targets.length)} URLs × ${String(variants.length)} variants) in ${seconds}s → ${out_dir}\n`,
	);
	process.stderr.write(
		`census: mobile overflow on ${String(overflowing.length)} URL(s)${overflowing.map((key) => `\n  ${key}`).join("")}\n`,
	);
	if (!args.check) return 0;
	if (problems.length === 0) {
		process.stderr.write("census: check passed\n");
		return 0;
	}
	process.stderr.write(
		`census: check FAILED (${String(problems.length)} problems)\n${problems.map((line) => `  ${line}\n`).join("")}`,
	);
	return 1;
};

// `bun run census -- --theme both` may forward the `--` separator itself.
install_network_guard();
const args = parse_args(process.argv.slice(2).filter((arg) => arg !== "--"));
if (!args.ok) {
	process.stderr.write(`${args.error}\n`);
	process.exit(2);
}
const booted: WorkerdHandle[] = [];
let code = 1;
try {
	code = await run(args.value, booted);
} finally {
	set_test_db(null);
	for (const handle of booted.toReversed()) await handle.dispose();
	await dispose_runtime_cache();
}
process.exit(code);
