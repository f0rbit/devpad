/**
 * Screenshot census over the BUILT unified bundle (ui-system, tasks 0.1 + 3.0).
 *
 * Boots and seeds exactly the render crawl's environment
 * (`tests/render/routes.ts`), resolves every crawled URL (following the same
 * `Astro.redirect` hops the crawl follows, never into `/api/*`), then drives
 * Playwright Chromium over each page × theme × viewport — plus the
 * interaction states in `states.ts` — and writes
 *
 *   .census/<stamp>/<app>__<route-slug>[__state-<name>]__<theme>[__mobile].png
 *   .census/<stamp>/census.json
 *   .census/latest → <stamp>        (newest full run; `--only` runs → latest-partial,
 *                                    `--check` runs → latest-check)
 *
 * Only the newest `--keep` run dirs (default 4) survive a run, plus whatever a
 * `latest*` link points at.
 *
 * The shot key `<app>__<route-slug>` names the page by its static path
 * segments plus its fixture context's tag (`main__run-awaiting`,
 * `main__project-pipeline-awaiting`, `main__project-canvas-staging`).
 *
 * `--check` additionally asserts (exit 1 on any problem): no mobile page is
 * wider than the viewport (`scrollWidth > 391`) — there is no allowlist; no
 * `island-error` / `render-error` testid; no console error; the crawl's
 * expected status; every state reached; no document more than 400px taller
 * than its last visible element (`height_excess`); no text column collapsed
 * to roughly one character per line (`collapsed_text`, any shot); at most one
 * primary decision (`.btn-primary`) in the first viewport per view — the
 * page, and each open modal on its own; a row/card action repeated down a
 * list counts once (`primaries`, `primary_count`). `--check` always shoots
 * desktop and mobile in both themes. State shots get every check except the
 * overflow one.
 *
 * Hermetic: bun's fetch is wrapped by the network guard, and the browser's
 * requests to anything but loopback / `*.localhost` / `*.invalid` are
 * aborted (and recorded). Every shot gets a fresh browser context, so no
 * cookie a page sets (the project home's `canvas_view`) leaks into another.
 *
 * Usage: `bun run census -- [--theme light|dark|both] [--mobile] [--check]
 *   [--only <glob,glob…>] [--crop] [--keep <n>]` (builds both bundles first; `census:run` /
 * `census:check:run` skip the build).
 */
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readlinkSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join, normalize, sep } from "node:path";
import { parseArgs } from "node:util";
import { err, ok, type Result } from "@f0rbit/corpus";
import { type Browser, type BrowserContext, chromium, devices } from "playwright";
import { z } from "zod";
import {
	type AppName,
	APPS,
	boot_render_env,
	type Context,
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
import {
	COLLAPSED_MAX_CH,
	COLLAPSED_MIN_LINES,
	COLLAPSED_MIN_TEXT,
	type CollapsedText,
	collapsed_text_problem,
	height_excess,
	HEIGHT_EXCESS_LIMIT_PX,
	is_collapsed_text,
	LATEST_LINKS,
	latest_link_for,
	MOBILE_MAX_SCROLL_WIDTH,
	type OverflowCulprit,
	overflow_problem,
	overflows,
	type PrimaryButton,
	primary_problem,
	runs_to_prune,
	too_tall,
} from "./runs";
import { find_collapsed_text } from "./probes";
import { CENSUS_STATES, type CensusState, state_matches } from "./states";

const RENDER_TIMEOUT_MS = 20_000;
const NAVIGATION_TIMEOUT_MS = 30_000;
const SETTLE_TIMEOUT_MS = 5_000;
const MAX_REDIRECT_HOPS = 3;
const CONCURRENCY = 4;
const DESKTOP_VIEWPORT = { width: 1280, height: 800 };
const ERROR_TESTIDS = ["island-error", "render-error"] as const;
const ASSETS_DIR = join(ROOT, "dist");
const CENSUS_DIR = join(ROOT, ".census");
const DEFAULT_KEEP = 4;
/** A path prefix renamed in shot keys: the run detail page reads `run-<tag>`, not `project-pipeline-runs-<tag>`. */
const SLUG_RENAMES: readonly (readonly [string, string])[] = [["project-pipeline-runs", "run"]];

// ─── args ────────────────────────────────────────────────────────────

type Theme = "light" | "dark";

const args_schema = z.object({
	theme: z.enum(["light", "dark", "both"]).default("light"),
	mobile: z.boolean().default(false),
	check: z.boolean().default(false),
	crop: z.boolean().default(false),
	only: z.string().min(1).optional(),
	keep: z.coerce.number().int().min(1).default(DEFAULT_KEEP),
});

type CensusArgs = {
	themes: Theme[];
	mobile: boolean;
	check: boolean;
	crop: boolean;
	only: string[] | null;
	keep: number;
};

const parse_args = (argv: string[]): Result<CensusArgs, string> => {
	const raw = parseArgs({
		args: argv,
		options: {
			theme: { type: "string" },
			mobile: { type: "boolean" },
			check: { type: "boolean" },
			crop: { type: "boolean" },
			only: { type: "string" },
			keep: { type: "string" },
		},
		allowPositionals: false,
		strict: false,
	});
	const parsed = args_schema.safeParse(raw.values);
	if (!parsed.success) return err(`census: bad arguments — ${parsed.error.message}`);
	const { theme, mobile, check, crop, keep } = parsed.data;
	const only =
		parsed.data.only === undefined
			? null
			: parsed.data.only
					.split(",")
					.map((glob) => glob.trim())
					.filter((glob) => glob !== "");
	if (only?.length === 0) return err("census: --only needs at least one glob");
	if (check) return ok({ themes: ["light", "dark"], mobile: true, check, crop, only, keep });
	return ok({ themes: theme === "both" ? ["light", "dark"] : [theme], mobile, check, crop, only, keep });
};

// ─── targets: the crawl's URLs, redirects resolved ───────────────────

type Target = {
	app: AppName;
	template: string;
	context: string;
	/** The `VARIANTS` suffix of the planned path (`""` = bare). */
	variant: string;
	/** The crawl's planned path (pre-redirect). */
	path: string;
	/** The page actually shot (after same-origin `Astro.redirect` hops). */
	url: string;
	/** `<app>:<pathname+search>` of `url` — names the page in `census.json`. */
	key: string;
	/** `<app>__<route-slug>` — the shot key (file-name prefix, `--only` subject). */
	shot_key: string;
	expected_status: number;
};

type Skipped = { app: AppName; template: string; path: string; reason: string };

const key_of = (app: AppName, url: string): string => {
	const parsed = new URL(url);
	return `${app}:${parsed.pathname}${parsed.search}`;
};

const slug_part = (part: string): string =>
	part
		.replace(/[^a-zA-Z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.toLowerCase();

/**
 * Static path segments, then the context's tag when a param value (path
 * segment or context query) was dropped, then any other query value:
 * `/project/<slug>/pipeline/runs/<id>` under "awaiting" → `run-awaiting`.
 */
const slug_for = (url: string, context: Context): Result<string, string> => {
	const parsed = new URL(url);
	const values = new Set(Object.values(context.params));
	const segments = parsed.pathname
		.split("/")
		.filter((segment) => segment !== "")
		.map(decodeURIComponent);
	const kept = segments.filter((segment) => !values.has(segment));
	const context_query = new URLSearchParams(context.query ?? "");
	const from_context = (name: string, value: string): boolean => context_query.get(name) === value;
	const extra = [...parsed.searchParams]
		.filter(([name, value]) => !from_context(name, value))
		.map(([, value]) => value);
	const parametrized =
		kept.length !== segments.length || [...parsed.searchParams].some(([name, value]) => from_context(name, value));
	if (parametrized && context.tag === undefined) return err(`context "${context.name}" fills params but has no tag`);
	const path = SLUG_RENAMES.reduce(
		(current, [from, to]) =>
			current === from || current.startsWith(`${from}-`) ? `${to}${current.slice(from.length)}` : current,
		slug_part(kept.join("-")),
	);
	const parts = [path === "" ? "index" : path, ...(parametrized ? [context.tag ?? ""] : []), ...extra];
	return ok(parts.map(slug_part).join("-"));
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
	contexts: readonly Context[],
): Promise<Result<{ targets: Target[]; skipped: Skipped[] }, string[]>> => {
	const targets: Target[] = [];
	const skipped: Skipped[] = [];
	const failures: string[] = [];
	const seen = new Set<string>();
	const shot_keys = new Map<string, string>();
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
				const slug = slug_for(resolved.value, entry.context);
				if (!slug.ok) {
					failures.push(`${app}:${entry.path}: ${slug.error}`);
					continue;
				}
				const shot_key = `${app}__${slug.value}`;
				const clash = shot_keys.get(shot_key);
				if (clash !== undefined) failures.push(`shot key "${shot_key}" names both ${clash} and ${key}`);
				shot_keys.set(shot_key, key);
				const redirected = resolved.value !== `${origin}${entry.path}`;
				targets.push({
					app,
					template: template.template,
					context: entry.context.name,
					variant: entry.variant,
					path: entry.path,
					url: resolved.value,
					key,
					shot_key,
					expected_status: redirected ? 200 : (EXPECTED_STATUS[`${app}:${template.template}`] ?? 200),
				});
			}
		}
	}
	return failures.length > 0 ? err(failures) : ok({ targets, skipped });
};

// ─── shot plan: pages + states, narrowed by --only ───────────────────

type Planned = {
	target: Target;
	state: CensusState | null;
	/** The URL navigated to (the target's, plus the state's query). */
	url: string;
	shot_key: string;
};

const with_query = (url: string, query: Readonly<Record<string, string>> | undefined): string => {
	if (query === undefined) return url;
	const parsed = new URL(url);
	for (const [name, value] of Object.entries(query)) parsed.searchParams.set(name, value);
	return parsed.href;
};

const plan_shots = (targets: readonly Target[]): Result<Planned[], string[]> => {
	const planned: Planned[] = targets.map((target) => ({
		target,
		state: null,
		url: target.url,
		shot_key: target.shot_key,
	}));
	const failures: string[] = [];
	for (const state of CENSUS_STATES) {
		const bases = targets.filter((target) => state_matches(state.on, target));
		if (bases.length === 0) failures.push(`state "${state.name}": no crawled page matches ${JSON.stringify(state.on)}`);
		for (const target of bases)
			planned.push({
				target,
				state,
				url: with_query(target.url, state.query),
				shot_key: `${target.shot_key}__state-${state.name}`,
			});
	}
	return failures.length > 0 ? err(failures) : ok(planned);
};

/** A page matches when its own key or (for a state) its base page's key matches a glob. */
const select_shots = (planned: readonly Planned[], globs: readonly string[]): Planned[] => {
	const compiled = globs.map((glob) => new Bun.Glob(glob));
	const matches = (key: string): boolean => compiled.some((glob) => glob.match(key));
	return planned.filter((entry) => matches(entry.shot_key) || (entry.state !== null && matches(entry.target.shot_key)));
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

/**
 * The element that pushes a mobile page past the viewport: the rightmost one
 * overflowing its own parent outside any clipping scroller, else simply the
 * rightmost element past the device width.
 */
type Shot = {
	app: AppName;
	template: string;
	context: string;
	url: string;
	key: string;
	shot_key: string;
	/** The interaction state (`states.ts`), or null for the page as loaded. */
	state: string | null;
	theme: Theme;
	mobile: boolean;
	file: string;
	status: number | null;
	expected_status: number;
	scroll_width: number;
	viewport_width: number;
	overflow_culprit: OverflowCulprit | null;
	/** px the document runs below its last visible element (or the viewport, when shorter). */
	height_excess: number;
	/** Collapsed text columns reported by `probes.ts`' `find_collapsed_text`, worst first. */
	collapsed_text: CollapsedText[];
	/** Visible `.btn-primary` elements in the first viewport, and what they are. */
	primary_count: number;
	primaries: PrimaryButton[];
	console_errors: string[];
	error_testids: string[];
	blocked_requests: string[];
	/** The network went idle within the settle window (false = shot taken while still fetching). */
	network_idle: boolean;
	failure: string | null;
};

const file_for = (shot_key: string, theme: Theme, mobile: boolean): string =>
	`${shot_key}__${theme}${mobile ? "__mobile" : ""}.png`;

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

/** Runs in the page. */
const find_overflow_culprit = (limit: number): OverflowCulprit | null => {
	// oxlint-disable-next-line unicorn/consistent-function-scoping -- page.evaluate serialises find_overflow_culprit alone, so its helpers must live inside it
	const clipped = (element: Element): boolean => {
		for (let parent = element.parentElement; parent !== null && parent !== document.body; parent = parent.parentElement)
			if (getComputedStyle(parent).overflowX !== "visible") return true;
		return false;
	};
	// oxlint-disable-next-line unicorn/consistent-function-scoping -- page.evaluate serialises find_overflow_culprit alone, so its helpers must live inside it
	const describe = (element: Element): string => {
		const testid = element.getAttribute("data-testid");
		const classes = Array.from(element.classList)
			.slice(0, 3)
			.map((name) => `.${CSS.escape(name)}`);
		return `${element.tagName.toLowerCase()}${element.id === "" ? "" : `#${CSS.escape(element.id)}`}${testid === null ? "" : `[data-testid="${testid}"]`}${classes.join("")}`;
	};
	const path_of = (element: Element): string => {
		const parts: string[] = [];
		for (
			let node: Element | null = element;
			node !== null && node !== document.body && parts.length < 4;
			node = node.parentElement
		)
			parts.unshift(describe(node));
		return parts.join(" > ");
	};
	let culprit: { element: Element; right: number } | null = null;
	let widest: { element: Element; right: number } | null = null;
	for (const element of Array.from(document.body.querySelectorAll("*"))) {
		const rect = element.getBoundingClientRect();
		const right = rect.right + window.scrollX;
		if (rect.width === 0 || right <= limit) continue;
		if (widest === null || right > widest.right) widest = { element, right };
		if (clipped(element)) continue;
		const parent_right = (element.parentElement?.getBoundingClientRect().right ?? 0) + window.scrollX;
		if (right > parent_right + 0.5 && (culprit === null || right > culprit.right)) culprit = { element, right };
	}
	// Text spilling out of its element (an unwrapped `<pre>`) widens the page without any box crossing the edge.
	const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
	const range = document.createRange();
	for (let text = walker.nextNode(); text !== null; text = walker.nextNode()) {
		const owner = text.parentElement;
		if (owner === null || (text.textContent ?? "").trim() === "") continue;
		range.selectNodeContents(text);
		const right = range.getBoundingClientRect().right + window.scrollX;
		if (right <= limit || getComputedStyle(owner).overflowX !== "visible" || clipped(owner)) continue;
		const owner_right = owner.getBoundingClientRect().right + window.scrollX;
		if (right > owner_right + 0.5 && (culprit === null || right > culprit.right)) culprit = { element: owner, right };
	}
	const pick = culprit ?? widest;
	return pick === null ? null : { selector: path_of(pick.element), right: Math.round(pick.right) };
};

/**
 * Runs in the page: the bottom of the lowest element that actually paints —
 * non-empty, not hidden, not `position: fixed`, and clipped by every ancestor
 * that clips (overflow ≠ visible, `clip`, `clip-path`), so a visually-hidden
 * element overflowing its 1px box doesn't count.
 */
const visible_content_bottom = (): number => {
	const styles = new Map<Element, CSSStyleDeclaration>();
	// oxlint-disable-next-line unicorn/consistent-function-scoping -- page.evaluate serialises visible_content_bottom alone, so its helpers must live inside it
	const style_of = (element: Element): CSSStyleDeclaration => {
		const cached = styles.get(element);
		if (cached !== undefined) return cached;
		const computed = getComputedStyle(element);
		styles.set(element, computed);
		return computed;
	};
	let bottom = 0;
	for (const element of Array.from(document.body.querySelectorAll("*"))) {
		const rect = element.getBoundingClientRect();
		if (rect.width < 2 || rect.height < 2) continue;
		const style = style_of(element);
		if (style.visibility === "hidden" || style.position === "fixed" || style.opacity === "0") continue;
		if (style.getPropertyValue("clip") !== "auto" || style.clipPath !== "none") continue;
		let visible_bottom = rect.bottom;
		let hidden = false;
		for (
			let parent = element.parentElement;
			parent !== null && parent !== document.body;
			parent = parent.parentElement
		) {
			const parent_style = style_of(parent);
			if (parent_style.getPropertyValue("clip") !== "auto" || parent_style.clipPath !== "none") {
				hidden = true;
				break;
			}
			if (parent_style.overflowY === "visible") continue;
			const parent_rect = parent.getBoundingClientRect();
			visible_bottom = Math.min(visible_bottom, parent_rect.bottom);
			if (visible_bottom - Math.max(rect.top, parent_rect.top) < 2) {
				hidden = true;
				break;
			}
		}
		if (!hidden) bottom = Math.max(bottom, visible_bottom + window.scrollY);
	}
	return bottom;
};

/**
 * Runs in the page: every visible `.btn-primary` inside the current (first)
 * viewport, with the view it belongs to (an open modal/dialog, else the page)
 * and a key shared by the same action repeated in sibling rows/cards — two
 * primaries whose branches off their common ancestor have the same tag and
 * classes and reach the button by the same path.
 */
const find_primaries = (): PrimaryButton[] => {
	// oxlint-disable-next-line unicorn/consistent-function-scoping -- page.evaluate serialises find_primaries alone, so its helpers must live inside it
	const signature = (element: Element): string =>
		`${element.tagName.toLowerCase()}${Array.from(element.classList)
			.toSorted()
			.map((name) => `.${name}`)
			.join("")}`;
	// oxlint-disable-next-line unicorn/consistent-function-scoping -- page.evaluate serialises find_primaries alone, so its helpers must live inside it
	const chain = (element: Element): Element[] => {
		const nodes: Element[] = [];
		for (let node: Element | null = element; node !== null; node = node.parentElement) nodes.unshift(node);
		return nodes;
	};
	// oxlint-disable-next-line unicorn/consistent-function-scoping -- page.evaluate serialises find_primaries alone, so its helpers must live inside it
	const path_below = (ancestor_chain: Element[], from: number): string =>
		ancestor_chain.slice(from).map(signature).join(">");
	const visible = Array.from(document.querySelectorAll(".btn-primary")).filter((element) => {
		const rect = element.getBoundingClientRect();
		if (rect.width < 2 || rect.height < 2) return false;
		if (rect.bottom <= 0 || rect.top >= window.innerHeight || rect.right <= 0 || rect.left >= window.innerWidth)
			return false;
		const style = getComputedStyle(element);
		return style.visibility !== "hidden" && style.opacity !== "0";
	});
	const chains = visible.map(chain);
	const repeat_keys: (string | null)[] = visible.map(() => null);
	for (let a = 0; a < chains.length; a++) {
		for (let b = a + 1; b < chains.length; b++) {
			const [left, right] = [chains[a], chains[b]];
			let split = 0;
			while (split < left.length && split < right.length && left[split] === right[split]) split++;
			if (split === 0 || split >= left.length || split >= right.length) continue;
			const [branch, other] = [left[split], right[split]];
			const same_branch = signature(branch) === signature(other);
			const same_path = path_below(left, split + 1) === path_below(right, split + 1);
			if (!same_branch || !same_path) continue;
			const key = `${path_below(left.slice(0, split), 0)}|${signature(branch)}|${path_below(left, split + 1)}`;
			repeat_keys[a] = key;
			repeat_keys[b] = key;
		}
	}
	return visible.map((element, index) => {
		const dialog = element.closest('dialog[open], [role="dialog"], [aria-modal="true"]');
		const text = element.textContent.replace(/\s+/g, " ").trim();
		return {
			label: text === "" ? (element.getAttribute("aria-label") ?? signature(element)) : text,
			view: dialog === null ? "page" : `dialog ${signature(dialog)}`,
			repeat_key: repeat_keys[index],
		};
	});
};

type ShootOptions = { theme: Theme; mobile: boolean; crop: boolean; out_dir: string };

const shoot = async (context: BrowserContext, entry: Planned, options: ShootOptions): Promise<Shot> => {
	const { target, state } = entry;
	const { theme, mobile } = options;
	const file = file_for(entry.shot_key, theme, mobile);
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

	const base: Omit<
		Shot,
		| "status"
		| "scroll_width"
		| "viewport_width"
		| "overflow_culprit"
		| "height_excess"
		| "collapsed_text"
		| "primary_count"
		| "primaries"
		| "network_idle"
		| "failure"
	> = {
		app: target.app,
		template: target.template,
		context: target.context,
		url: entry.url,
		key: target.key,
		shot_key: entry.shot_key,
		state: state?.name ?? null,
		theme,
		mobile,
		file,
		expected_status: target.expected_status,
		console_errors,
		error_testids: [],
		blocked_requests,
	};
	const response = await settle(page.goto(entry.url, { waitUntil: "load", timeout: NAVIGATION_TIMEOUT_MS }));
	if (!response.ok) {
		await page.close();
		return {
			...base,
			status: null,
			scroll_width: 0,
			viewport_width: 0,
			overflow_culprit: null,
			height_excess: 0,
			collapsed_text: [],
			primary_count: 0,
			primaries: [],
			network_idle: false,
			failure: response.error,
		};
	}
	// Islands hydrate and fetch after `load`; the built bundle has no HMR socket, so idle is reachable.
	let idle = await settle(page.waitForLoadState("networkidle", { timeout: SETTLE_TIMEOUT_MS }));
	const acted = state?.act === undefined ? ok(undefined) : await settle(state.act(page));
	if (state?.act !== undefined)
		idle = await settle(page.waitForLoadState("networkidle", { timeout: SETTLE_TIMEOUT_MS }));
	const measured = await page.evaluate(
		(testids) => ({
			scroll_width: document.documentElement.scrollWidth,
			scroll_height: (document.scrollingElement ?? document.documentElement).scrollHeight,
			viewport_width: window.innerWidth,
			viewport_height: window.innerHeight,
			error_testids: testids.filter((testid) => document.querySelector(`[data-testid="${testid}"]`) !== null),
		}),
		[...ERROR_TESTIDS],
	);
	// The mobile layout viewport widens to the content (`innerWidth` then equals `scrollWidth`), so measure against the device width.
	const overflow_culprit =
		mobile && measured.scroll_width > MOBILE_MAX_SCROLL_WIDTH
			? await page.evaluate(find_overflow_culprit, MOBILE_MAX_SCROLL_WIDTH)
			: null;
	const content_bottom = await page.evaluate(visible_content_bottom);
	const collapsed_text = await page.evaluate(find_collapsed_text, {
		min_lines: COLLAPSED_MIN_LINES,
		max_ch: COLLAPSED_MAX_CH,
		min_text: COLLAPSED_MIN_TEXT,
	});
	const primaries = await page.evaluate(find_primaries);
	const shot = await settle(
		page.screenshot({ path: join(options.out_dir, file), fullPage: !(options.crop || state?.viewport === true) }),
	);
	const status = response.value?.status() ?? null;
	// A resource failing to load is an error, except the two the census causes or expects:
	// a request it aborted itself (hermetic) and the document answering its expected non-200 status.
	for (const failed of failed_resources) {
		if (blocked_requests.includes(failed.url)) continue;
		if (failed.url === page.url() && status === target.expected_status) continue;
		console_errors.push(`${failed.text} (${failed.url})`);
	}
	await page.close();
	const failure = !acted.ok
		? `state "${state?.name ?? ""}" not reached: ${acted.error}`
		: shot.ok
			? null
			: `screenshot failed: ${shot.error}`;
	return {
		...base,
		status,
		scroll_width: measured.scroll_width,
		network_idle: idle.ok,
		viewport_width: measured.viewport_width,
		overflow_culprit,
		height_excess: height_excess({
			scroll_height: measured.scroll_height,
			content_bottom,
			viewport_height: measured.viewport_height,
		}),
		collapsed_text,
		primary_count: primaries.length,
		primaries,
		error_testids: measured.error_testids,
		failure,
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

const check_problems = (shots: readonly Shot[]): string[] => {
	const problems: string[] = [];
	for (const shot of shots) {
		const label = `${shot.file} (${shot.url})`;
		if (shot.failure !== null) problems.push(`${label}: ${shot.failure}`);
		if (shot.status !== shot.expected_status)
			problems.push(`${label}: status ${String(shot.status)}, expected ${String(shot.expected_status)}`);
		for (const testid of shot.error_testids) problems.push(`${label}: renders data-testid="${testid}"`);
		for (const message of shot.console_errors) problems.push(`${label}: console error — ${message}`);
		if (too_tall(shot.height_excess))
			problems.push(
				`${label}: document is ${String(shot.height_excess)}px taller than its last visible element (limit ${String(HEIGHT_EXCESS_LIMIT_PX)}px) — something invisible is stretching the page`,
			);
		const overflow = overflow_problem(shot, label);
		if (overflow !== null) problems.push(overflow);
		const collapsed = collapsed_text_problem(shot.collapsed_text, label);
		if (collapsed !== null) problems.push(collapsed);
		const crowded = primary_problem(shot.primaries, label);
		if (crowded !== null) problems.push(crowded);
	}
	return problems;
};

// ─── main ────────────────────────────────────────────────────────────

const stamp = (): string => new Date().toISOString().replace(/[:.]/g, "-");

/** `.census/<link>` → the run dir (relative, so the tree stays movable). */
const point_link = (link: string, run_name: string): void => {
	const path = join(CENSUS_DIR, link);
	rmSync(path, { force: true });
	symlinkSync(run_name, path);
};

const link_target = (link: string): string | null => {
	const path = join(CENSUS_DIR, link);
	return existsSync(path) ? readlinkSync(path) : null;
};

/** Drops all but the newest `keep` run dirs, never one a `latest*` link points at. */
const prune_runs = (keep: number): string[] => {
	const protect = new Set(LATEST_LINKS.map(link_target).filter((target) => target !== null));
	const pruned = runs_to_prune(readdirSync(CENSUS_DIR), keep, protect);
	for (const name of pruned) rmSync(join(CENSUS_DIR, name), { recursive: true, force: true });
	return pruned;
};

const run = async (args: CensusArgs, booted: WorkerdHandle[]): Promise<number> => {
	const started = performance.now();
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
	const all_shots = plan_shots(targets);
	if (!all_shots.ok) {
		process.stderr.write(`census: state planning failed\n${all_shots.error.map((line) => `  ${line}\n`).join("")}`);
		return 1;
	}
	const selected = args.only === null ? all_shots.value : select_shots(all_shots.value, args.only);
	if (args.only !== null) {
		process.stderr.write(
			`census: --only ${args.only.join(",")} matched ${String(selected.length)} key(s)${selected.map((entry) => `\n  ${entry.shot_key}`).join("")}\n`,
		);
		if (selected.length === 0) return 2;
	}

	const run_name = stamp();
	const out_dir = join(CENSUS_DIR, run_name);
	mkdirSync(out_dir, { recursive: true });
	const link = latest_link_for(args);
	point_link(link, run_name);
	const pruned = prune_runs(args.keep);
	if (pruned.length > 0)
		process.stderr.write(
			`census: pruned ${String(pruned.length)} old run(s), keeping the newest ${String(args.keep)}\n`,
		);
	const variants = args.themes.flatMap((theme) =>
		(args.mobile ? [false, true] : [false]).map((mobile) => ({ theme, mobile })),
	);
	const jobs = variants.flatMap((variant) =>
		selected
			.filter((entry) => !(variant.mobile && entry.state?.desktop_only === true))
			.map((entry) => ({ entry, ...variant })),
	);

	const browser = await chromium.launch();
	const shots = await pool(jobs, CONCURRENCY, async (job) => {
		const context = await new_context(browser, env.main, job.mobile);
		const shot = await shoot(context, job.entry, {
			theme: job.theme,
			mobile: job.mobile,
			crop: args.crop,
			out_dir,
		});
		await context.close();
		return shot;
	});
	await browser.close();

	const problems = args.check ? check_problems(shots) : [];
	const overflowing = [...new Set(shots.filter(overflows).map((shot) => shot.key))];
	const too_tall_shots = shots.filter((shot) => too_tall(shot.height_excess)).map((shot) => shot.file);
	const collapsed_shots = shots.filter((shot) => shot.collapsed_text.some(is_collapsed_text)).map((shot) => shot.file);
	const failed = shots.filter((shot) => shot.failure !== null);
	writeFileSync(
		join(out_dir, "census.json"),
		`${JSON.stringify({ args, out_dir, targets: targets.length, skipped, overflowing, too_tall: too_tall_shots, collapsed: collapsed_shots, problems, shots }, null, "\t")}\n`,
	);

	for (const app of APPS) {
		const count = targets.filter((target) => target.app === app).length;
		process.stderr.write(`census: ${app} — ${String(count)} URLs\n`);
	}
	const seconds = ((performance.now() - started) / 1000).toFixed(1);
	const states = selected.filter((entry) => entry.state !== null).length;
	process.stderr.write(
		`census: ${String(shots.length)} shots (${String(selected.length - states)} pages + ${String(states)} states × ${String(variants.length)} variants, desktop-only states skipped on mobile) in ${seconds}s\n`,
	);
	process.stderr.write(
		`census: mobile overflow on ${String(overflowing.length)} URL(s)${overflowing.map((key) => `\n  ${key}`).join("")}\n`,
	);
	process.stderr.write(
		`census: ${String(too_tall_shots.length)} shot(s) taller than their content by > ${String(HEIGHT_EXCESS_LIMIT_PX)}px${too_tall_shots.map((file) => `\n  ${file}`).join("")}\n`,
	);
	process.stderr.write(
		`census: collapsed text columns on ${String(collapsed_shots.length)} shot(s)${collapsed_shots.map((file) => `\n  ${file}`).join("")}\n`,
	);
	for (const shot of failed) process.stderr.write(`census: FAILED ${shot.file} — ${shot.failure ?? ""}\n`);
	const code = summarise(args, problems);
	process.stderr.write(`census: output → ${out_dir} (also .census/${link})\n`);
	return code;
};

const summarise = (args: CensusArgs, problems: readonly string[]): number => {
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
