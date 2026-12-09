/**
 * Before/after pairs for census critics (ui-system task 3.0).
 *
 * For every census key matching the given globs, looks the key up in
 * `audit-map.json`, then composes `before | after` side by side (labelled)
 * from the phase-0 audit shot and the census run's shot, per theme (and
 * mobile with `--mobile`), into `<run>/pairs/<key>__<theme>[__mobile].png`.
 * Composition is a Playwright screenshot of a two-`<img>` page — no image deps.
 *
 * Usage: `bun run census:pair -- [--theme light|dark|both] [--mobile]
 *   [--run <census run dir>] [--before <audit shots dir>] <key-glob>…`
 * Defaults: `--run` is the newer of `.census/latest` and `.census/latest-partial`
 * (a `census --only …` run), never `latest-check`; `--before` is `.plans/ui-audit/shots`
 * in this checkout, else in the primary checkout (`.plans/` is untracked, so a
 * linked worktree has none).
 */
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { chromium } from "playwright";
import { z } from "zod";
import { ROOT } from "../runtime/workerd";

const MAP_PATH = join(import.meta.dir, "audit-map.json");
const AUDIT_SHOTS = join(".plans", "ui-audit", "shots");
const GUTTER_PX = 24;

const map_schema = z.object({
	pairs: z.record(z.string(), z.string()),
	unpaired: z.record(z.string(), z.string()),
});

const args_schema = z.object({
	theme: z.enum(["light", "dark", "both"]).default("light"),
	mobile: z.boolean().default(false),
	run: z.string().optional(),
	before: z.string().optional(),
});

const fail = (message: string): never => {
	process.stderr.write(`census:pair: ${message}\n`);
	process.exit(2);
};

/** The primary checkout: the parent of git's common dir (a linked worktree's `.git` file points into it). */
const primary_checkout = (): string | null => {
	const result = Bun.spawnSync(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: ROOT });
	if (result.exitCode !== 0) return null;
	return dirname(result.stdout.toString().trim());
};

const audit_dir = (explicit: string | undefined): string => {
	if (explicit !== undefined) return resolve(explicit);
	const candidates = [join(ROOT, AUDIT_SHOTS)];
	const primary = primary_checkout();
	if (primary !== null) candidates.push(join(primary, AUDIT_SHOTS));
	return (
		candidates.find((dir) => existsSync(dir)) ?? fail(`no audit shots at ${candidates.join(" or ")} (pass --before)`)
	);
};

const data_url = (file: string): string => `data:image/png;base64,${readFileSync(file).toString("base64")}`;

const page_html = (
	before: { label: string; file: string },
	after: { label: string; file: string },
): string => `<!doctype html>
<html><head><style>
	body { margin: 0; padding: ${String(GUTTER_PX)}px; background: #888; font: 600 20px/1.3 system-ui, sans-serif; color: #fff; }
	.row { display: flex; gap: ${String(GUTTER_PX)}px; align-items: flex-start; width: max-content; }
	figure { margin: 0; }
	figcaption { margin-bottom: 8px; }
	img { display: block; outline: 1px solid #000; }
</style></head><body><div class="row">
	<figure><figcaption>${before.label}</figcaption><img src="${data_url(before.file)}"></figure>
	<figure><figcaption>${after.label}</figcaption><img src="${data_url(after.file)}"></figure>
</div></body></html>`;

const raw = parseArgs({
	args: process.argv.slice(2).filter((arg) => arg !== "--"),
	options: {
		theme: { type: "string" },
		mobile: { type: "boolean" },
		run: { type: "string" },
		before: { type: "string" },
	},
	allowPositionals: true,
	strict: true,
});
const parsed = args_schema.safeParse(raw.values);
if (!parsed.success) fail(`bad arguments — ${parsed.error.message}`);
const args = parsed.success ? parsed.data : fail("unreachable");
if (raw.positionals.length === 0) fail("give at least one census key glob (e.g. 'main__run-*' or '*')");

const map = map_schema.parse(JSON.parse(readFileSync(MAP_PATH, "utf-8")));
/** Run dirs are ISO stamps, so the larger link target is the newer run. */
const newest_screenshot_run = (): string => {
	const targets = ["latest", "latest-partial"]
		.map((link) => join(ROOT, ".census", link))
		.filter((path) => existsSync(path))
		.map((path) => realpathSync(path))
		.toSorted();
	return targets.at(-1) ?? fail("no census run yet — run `bun run census` first");
};
const run_dir = realpathSync(resolve(args.run ?? newest_screenshot_run()));
const before_dir = audit_dir(args.before);
const out_dir = join(run_dir, "pairs");
mkdirSync(out_dir, { recursive: true });

const globs = raw.positionals.map((glob) => new Bun.Glob(glob));
const audit_by_key = new Map(Object.entries(map.pairs).map(([audit, key]) => [key, audit]));
const keys = [...audit_by_key.keys()].filter((key) => globs.some((glob) => glob.match(key)));
if (keys.length === 0) fail(`no mapped census key matches ${raw.positionals.join(" ")}`);

const themes = args.theme === "both" ? ["light", "dark"] : [args.theme];
const variants = themes.flatMap((theme) =>
	[false, ...(args.mobile ? [true] : [])].map((mobile) => ({ theme, mobile })),
);
const suffix = (theme: string, mobile: boolean): string => `__${theme}${mobile ? "__mobile" : ""}.png`;

const browser = await chromium.launch();
const page = await browser.newPage({ deviceScaleFactor: 1 });
const written: string[] = [];
const missing: string[] = [];
for (const key of keys) {
	const audit = audit_by_key.get(key) ?? key;
	for (const { theme, mobile } of variants) {
		const before = join(before_dir, `${audit}${suffix(theme, mobile)}`);
		const after = join(run_dir, `${key}${suffix(theme, mobile)}`);
		const absent = [before, after].filter((file) => !existsSync(file));
		if (absent.length > 0) {
			missing.push(`${key}${suffix(theme, mobile)} — missing ${absent.join(", ")}`);
			continue;
		}
		await page.setContent(
			page_html({ label: `before · audit ${audit}`, file: before }, { label: `after · census ${key}`, file: after }),
		);
		await page.waitForFunction(() => Array.from(document.images).every((image) => image.complete));
		const out = join(out_dir, `${key}${suffix(theme, mobile)}`);
		await page.locator(".row").screenshot({ path: out });
		written.push(out);
	}
}
await browser.close();

for (const line of missing) process.stderr.write(`census:pair: SKIP ${line}\n`);
process.stderr.write(`census:pair: ${String(written.length)} pair(s) → ${out_dir}\n`);
process.exit(written.length > 0 ? 0 : 1);
