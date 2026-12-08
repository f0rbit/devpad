#!/usr/bin/env bun
/**
 * @module scripts/check-tokens
 *
 * UI guardrail (ui-system plan, phase 0): every `var(--x)` read in
 * `apps/{name}/src/**` and `packages/core/src/ui/**` (`.css`, `.tsx`, `.ts`,
 * `.astro` — markup, inline styles and `<style>` blocks alike) must name a
 * KNOWN custom property. Known =
 *   - custom properties declared by `@f0rbit/ui`'s `styles.css` (resolved
 *     through the package's `./styles` export, not a hardcoded path), ∪
 *   - custom properties declared anywhere in the scanned sources (`--x:` in
 *     CSS / astro `<style>` / inline `style="…"`, `"--x":` JSX style keys,
 *     `setProperty("--x", …)`), ∪
 *   - the explicit `allowlist` in `check-tokens.baseline.json`.
 * A `var(--x, fallback)` whose `--x` is unknown still counts — the fallback
 * hides the bug, it doesn't fix it.
 *
 * Ratchet: findings are keyed `file:--token` (no line numbers, so unrelated
 * edits never churn the baseline). A finding not in `findings` fails; a
 * `findings` entry that no longer occurs fails ("remove it"); an `allowlist`
 * entry that is now declared by the library or the sources fails ("redundant").
 *
 * `--seed` rewrites `findings` from the current tree. It exists for phase
 * bootstrap ONLY — never use it to absorb a new violation.
 */
import { join } from "node:path";
import { z } from "zod";
import {
	compare_set,
	read_json,
	read_ui_sources,
	repo_root,
	seeding,
	type SourceFile,
	strip_comments,
	kind_of,
	library_css,
	write,
	write_json,
} from "./ui-ratchet";

const EXTS = [".css", ".tsx", ".ts", ".astro"];
const VAR_RE = /var\(\s*(--[\w-]+)/g;
const DECL_RES = [/(?<![\w-])(--[\w-]+)\s*:/g, /["'`](--[\w-]+)["'`]\s*:/g, /setProperty\(\s*["'`](--[\w-]+)["'`]/g];

const baseline_schema = z.object({
	allowlist: z.array(z.string()),
	findings: z.array(z.string()),
});
export type TokenBaseline = z.infer<typeof baseline_schema>;

/** Every custom property declared in a chunk of text (CSS or TS/TSX/astro). */
export const declared_tokens = (text: string): Set<string> => {
	const names = new Set<string>();
	for (const pattern of DECL_RES) for (const match of text.matchAll(pattern)) names.add(match[1]);
	return names;
};

export const used_tokens = (text: string): Set<string> => new Set([...text.matchAll(VAR_RE)].map((match) => match[1]));

/** `file:--token` findings for every unknown token read across `files`. */
export const token_findings = (
	files: readonly SourceFile[],
	library: string,
	allowlist: readonly string[],
): string[] => {
	const stripped = files.map((file) => ({ path: file.path, text: strip_comments(file.content, kind_of(file.path)) }));
	const known = new Set([...declared_tokens(library), ...allowlist]);
	for (const file of stripped) for (const name of declared_tokens(file.text)) known.add(name);
	return stripped
		.flatMap((file) =>
			[...used_tokens(file.text)].filter((name) => !known.has(name)).map((name) => `${file.path}:${name}`),
		)
		.toSorted();
};

/** Allowlist entries the library or the sources now declare themselves. */
export const redundant_allowlist = (
	files: readonly SourceFile[],
	library: string,
	allowlist: readonly string[],
): string[] => {
	const declared = declared_tokens(library);
	for (const file of files)
		for (const name of declared_tokens(strip_comments(file.content, kind_of(file.path)))) declared.add(name);
	return allowlist.filter((name) => declared.has(name));
};

export type TokenReport = { added: string[]; stale: string[]; redundant: string[] };

export const check_tokens = (files: readonly SourceFile[], library: string, baseline: TokenBaseline): TokenReport => ({
	...compare_set(token_findings(files, library, baseline.allowlist), baseline.findings),
	redundant: redundant_allowlist(files, library, baseline.allowlist),
});

const baseline_path = join(import.meta.dir, "check-tokens.baseline.json");

const run = (): number => {
	const files = read_ui_sources(repo_root, EXTS);
	const library = library_css("@f0rbit/ui/styles");
	const baseline = read_json(baseline_path, baseline_schema);
	if (seeding()) {
		const findings = token_findings(files, library, baseline.allowlist);
		write_json(baseline_path, { allowlist: baseline.allowlist, findings });
		write(`token check: seeded ${String(findings.length)} finding(s) — phase bootstrap only`);
		return 0;
	}
	const report = check_tokens(files, library, baseline);
	const failures = report.added.length + report.stale.length + report.redundant.length;
	if (failures === 0) {
		write(`token check: ${String(files.length)} files, ${String(baseline.findings.length)} baselined, 0 new`);
		return 0;
	}
	write("token check failed (scripts/check-tokens.baseline.json):");
	for (const key of report.added) write(`  NEW undefined token ${key} — use a token the library or devpad declares`);
	for (const key of report.stale) write(`  STALE baseline entry ${key} no longer occurs — remove it`);
	for (const name of report.redundant) write(`  REDUNDANT allowlist entry ${name} is declared now — remove it`);
	return 1;
};

if (import.meta.main) process.exit(run());
