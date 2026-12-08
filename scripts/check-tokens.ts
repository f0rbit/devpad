#!/usr/bin/env bun
/**
 * @module scripts/check-tokens
 *
 * UI guardrail (ui-system plan): every `var(--x)` read in `apps/{name}/src/**`
 * and `packages/core/src/ui/**` (`.css`, `.tsx`, `.ts`, `.astro` — markup,
 * inline styles and `<style>` blocks alike) must name a KNOWN custom property.
 * Known =
 *   - the tokens `@f0rbit/ui` publishes in its `./tokens.json` export (every
 *     theme — resolved through the package export, not a hardcoded path), ∪
 *   - custom properties declared anywhere in the scanned sources (`--x:` in
 *     CSS / astro `<style>` / inline `style="…"`, `"--x":` JSX style keys,
 *     `setProperty("--x", …)`), ∪
 *   - the `allowlist` in the optional `check-tokens.baseline.json`.
 * A `var(--x, fallback)` whose `--x` is unknown still counts — the fallback
 * hides the bug, it doesn't fix it.
 *
 * The tree is clean, so there is no baseline file: a missing file means an
 * empty allowlist and zero tolerated findings. If one is ever reintroduced the
 * ratchet still applies — a finding not in `findings` fails; a `findings` entry
 * that no longer occurs fails ("remove it"); an `allowlist` entry that the
 * library or the sources now declare fails ("redundant").
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
	compare_set,
	kind_of,
	read_json,
	read_ui_sources,
	repo_root,
	type SourceFile,
	strip_comments,
	write,
} from "./ui-ratchet";

const EXTS = [".css", ".tsx", ".ts", ".astro"];
const VAR_RE = /var\(\s*(--[\w-]+)/g;
const DECL_RES = [/(?<![\w-])(--[\w-]+)\s*:/g, /["'`](--[\w-]+)["'`]\s*:/g, /setProperty\(\s*["'`](--[\w-]+)["'`]/g];

const baseline_schema = z.object({
	allowlist: z.array(z.string()),
	findings: z.array(z.string()),
});
export type TokenBaseline = z.infer<typeof baseline_schema>;

const EMPTY_BASELINE: TokenBaseline = { allowlist: [], findings: [] };

const tokens_json_schema = z.record(z.string(), z.record(z.string(), z.string()));

/** Every token name across every theme of a parsed `@f0rbit/ui/tokens.json`. */
export const library_tokens = (tokens: unknown): Set<string> =>
	new Set(Object.values(tokens_json_schema.parse(tokens)).flatMap((theme) => Object.keys(theme)));

/** Every custom property declared in a chunk of text (CSS or TS/TSX/astro). */
export const declared_tokens = (text: string): Set<string> => {
	const names = new Set<string>();
	for (const pattern of DECL_RES) for (const match of text.matchAll(pattern)) names.add(match[1]);
	return names;
};

export const used_tokens = (text: string): Set<string> => new Set([...text.matchAll(VAR_RE)].map((match) => match[1]));

const source_declared = (files: readonly SourceFile[]): Set<string> => {
	const names = new Set<string>();
	for (const file of files)
		for (const name of declared_tokens(strip_comments(file.content, kind_of(file.path)))) names.add(name);
	return names;
};

/** `file:--token` findings for every unknown token read across `files`. */
export const token_findings = (
	files: readonly SourceFile[],
	library: ReadonlySet<string>,
	allowlist: readonly string[],
): string[] => {
	const known = new Set([...library, ...allowlist, ...source_declared(files)]);
	return files
		.flatMap((file) =>
			[...used_tokens(strip_comments(file.content, kind_of(file.path)))]
				.filter((name) => !known.has(name))
				.map((name) => `${file.path}:${name}`),
		)
		.toSorted();
};

/** Allowlist entries the library or the sources now declare themselves. */
export const redundant_allowlist = (
	files: readonly SourceFile[],
	library: ReadonlySet<string>,
	allowlist: readonly string[],
): string[] => {
	const declared = source_declared(files);
	return allowlist.filter((name) => library.has(name) || declared.has(name));
};

export type TokenReport = { added: string[]; stale: string[]; redundant: string[] };

export const check_tokens = (
	files: readonly SourceFile[],
	library: ReadonlySet<string>,
	baseline: TokenBaseline,
): TokenReport => ({
	...compare_set(token_findings(files, library, baseline.allowlist), baseline.findings),
	redundant: redundant_allowlist(files, library, baseline.allowlist),
});

const baseline_path = join(import.meta.dir, "check-tokens.baseline.json");

/** The optional baseline: a missing file means nothing is tolerated. */
export const read_baseline = (path: string): TokenBaseline =>
	existsSync(path) ? read_json(path, baseline_schema) : EMPTY_BASELINE;

const read_library_tokens = (): Set<string> => {
	const path = Bun.resolveSync("@f0rbit/ui/tokens.json", join(repo_root, "packages", "core"));
	const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
	return library_tokens(parsed);
};

const run = (): number => {
	const files = read_ui_sources(repo_root, EXTS);
	const library = read_library_tokens();
	const baseline = read_baseline(baseline_path);
	const report = check_tokens(files, library, baseline);
	const failures = report.added.length + report.stale.length + report.redundant.length;
	if (failures === 0) {
		write(
			`token check: ${String(files.length)} files, ${String(library.size)} library tokens, ${String(baseline.findings.length)} baselined, 0 new`,
		);
		return 0;
	}
	write("token check failed:");
	for (const key of report.added)
		write(`  UNDEFINED token ${key} — use a token @f0rbit/ui/tokens.json or devpad declares`);
	for (const key of report.stale) write(`  STALE baseline entry ${key} no longer occurs — remove it`);
	for (const name of report.redundant) write(`  REDUNDANT allowlist entry ${name} is declared now — remove it`);
	return 1;
};

if (import.meta.main) process.exit(run());
