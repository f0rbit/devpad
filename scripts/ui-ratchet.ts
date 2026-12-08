/**
 * @module scripts/ui-ratchet
 *
 * Shared plumbing for the UI-system guardrail scripts (`check-tokens`,
 * `check-style-literals`, `check-class-collisions`): source walking, text
 * pre-processing (comment stripping, astro `<style>` extraction, span masking)
 * and the ratchet comparison.
 *
 * The ratchet rule: a check fails on any finding NOT in its baseline, and on
 * any baseline entry that no longer matches ("remove it") — so baselines may
 * only shrink and can never go stale. Counted findings (per-file `style=`
 * counts, per-file literal occurrences) may only go DOWN; a count lower than
 * the baseline fails until the baseline is lowered to match.
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

export const repo_root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const SKIP_DIRS = new Set(["node_modules", "dist", ".astro", ".git", ".wrangler"]);

/** Scan roots shared by every UI guardrail: every app's `src/` plus core's shared UI. */
export const ui_roots = (root: string): string[] => [
	...readdirSync(join(root, "apps")).map((app) => join(root, "apps", app, "src")),
	join(root, "packages", "core", "src", "ui"),
];

const walk = (dir: string, exts: readonly string[], out: string[]): string[] => {
	for (const entry of readdirSync(dir)) {
		if (SKIP_DIRS.has(entry)) continue;
		const full = join(dir, entry);
		if (statSync(full).isDirectory()) walk(full, exts, out);
		else if (exts.some((ext) => full.endsWith(ext))) out.push(full);
	}
	return out;
};

export type SourceFile = { path: string; content: string };

/** Every file under the UI roots with one of `exts`, keyed by repo-relative posix path. */
export const read_ui_sources = (root: string, exts: readonly string[]): SourceFile[] =>
	ui_roots(root)
		.filter((dir) => statSync(dir, { throwIfNoEntry: false })?.isDirectory() === true)
		.flatMap((dir) => walk(dir, exts, []))
		.toSorted()
		.map((full) => ({ path: relative(root, full).split(sep).join("/"), content: readFileSync(full, "utf8") }));

/** Replace `[start, end)` with spaces so offsets (and line numbers) survive. */
export const mask = (text: string, start: number, end: number): string =>
	text.slice(0, start) + " ".repeat(end - start) + text.slice(end);

const mask_all = (text: string, pattern: RegExp): string => {
	let out = text;
	for (const match of text.matchAll(pattern)) out = mask(out, match.index, match.index + match[0].length);
	return out;
};

export type FileKind = "css" | "astro" | "tsx" | "ts";

export const kind_of = (path: string): FileKind => {
	if (path.endsWith(".css")) return "css";
	if (path.endsWith(".astro")) return "astro";
	if (path.endsWith(".tsx")) return "tsx";
	return "ts";
};

/**
 * Masks comments: `/* … *\/` everywhere, `<!-- … -->` in astro, and `//` line
 * comments outside css (only when the `//` follows start-of-line, whitespace or
 * punctuation — so `https://` survives). Not a real tokenizer: a `//` inside a
 * string that follows a space is masked too, which only ever hides text.
 */
export const strip_comments = (text: string, kind: FileKind): string => {
	const blocks = mask_all(text, /\/\*[\s\S]*?\*\//g);
	const html = kind === "astro" ? mask_all(blocks, /<!--[\s\S]*?-->/g) : blocks;
	return kind === "css" ? html : mask_all(html, /(?<=^|[\s;{}(),])\/\/[^\n]*/gm);
};

/** Bodies of every `<style …>…</style>` block in an astro file. */
export const astro_style_blocks = (text: string): string[] =>
	[...text.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/g)].map((match) => match[1]);

/** CSS text of a file: the whole file for `.css`, the `<style>` blocks for `.astro`, nothing otherwise. */
export const css_text = (file: SourceFile): string => {
	const kind = kind_of(file.path);
	if (kind === "css") return strip_comments(file.content, "css");
	if (kind === "astro")
		return astro_style_blocks(file.content)
			.map((block) => strip_comments(block, "css"))
			.join("\n");
	return "";
};

/** End index (exclusive) of the balanced paren group opening at `open`, or the text length. */
export const balanced_end = (text: string, open: number): number => {
	let depth = 0;
	for (let i = open; i < text.length; i += 1) {
		if (text[i] === "(") depth += 1;
		if (text[i] === ")") depth -= 1;
		if (depth === 0) return i + 1;
	}
	return text.length;
};

export type SetRatchet = { added: string[]; stale: string[] };

export const compare_set = (found: Iterable<string>, baseline: Iterable<string>): SetRatchet => {
	const found_set = new Set(found);
	const base_set = new Set(baseline);
	return {
		added: [...found_set].filter((key) => !base_set.has(key)).toSorted(),
		stale: [...base_set].filter((key) => !found_set.has(key)).toSorted(),
	};
};

export type CountDelta = { key: string; found: number; baseline: number };
export type CountRatchet = { increased: CountDelta[]; decreased: CountDelta[] };

/** A key missing from `found` is a count of 0; a key missing from `baseline` is a baseline of 0. */
export const compare_counts = (
	found: Readonly<Record<string, number>>,
	baseline: Readonly<Record<string, number>>,
): CountRatchet => {
	const keys = [...new Set([...Object.keys(found), ...Object.keys(baseline)])].toSorted();
	const deltas = keys.map((key) => ({ key, found: found[key] ?? 0, baseline: baseline[key] ?? 0 }));
	return {
		increased: deltas.filter((delta) => delta.found > delta.baseline),
		decreased: deltas.filter((delta) => delta.found < delta.baseline),
	};
};

export const tally = (keys: Iterable<string>): Record<string, number> => {
	const counts: Record<string, number> = {};
	for (const key of keys) counts[key] = (counts[key] ?? 0) + 1;
	return counts;
};

/** A `@f0rbit/ui` stylesheet export (e.g. `@f0rbit/ui/styles`), resolved from core — the package that declares it. */
export const library_css = (specifier: string): string =>
	readFileSync(Bun.resolveSync(specifier, join(repo_root, "packages", "core")), "utf8");

export const read_json = <T>(path: string, schema: z.ZodType<T>): T => {
	const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
	return schema.parse(parsed);
};

export const write_json = (path: string, value: unknown): void => {
	writeFileSync(path, `${JSON.stringify(value, null, "\t")}\n`);
};

export const write = (line: string): void => {
	process.stderr.write(`${line}\n`);
};

/** True when the CLI was invoked with the explicit bootstrap flag. */
export const seeding = (): boolean => process.argv.includes("--seed");

export const string_set_schema = z.array(z.string());
export const count_map_schema = z.record(z.string(), z.number().int().positive());
