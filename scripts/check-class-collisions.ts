#!/usr/bin/env bun
/**
 * @module scripts/check-class-collisions
 *
 * UI guardrail (ui-system plan, phase 0): app CSS must not restyle
 * `@f0rbit/ui`'s own classes. Fails when a selector in app CSS
 * (`apps/{name}/src/**\/*.css`, `packages/core/src/ui/**\/*.css`, and astro
 * `<style>` blocks) contains a class name that the library declares in its
 * `components.css` or `utilities.css` (resolved through the package's
 * `./styles/components` + `./styles/utilities` exports — the same layers the
 * build concatenates into `styles.css`). A compound/descendant selector counts
 * too (`.timeline-item .card` restyles `.card`).
 *
 * Ratchet: findings are keyed `file:.class` (no line numbers). A finding not
 * in the baseline fails; a baseline entry that no longer occurs fails
 * ("remove it").
 *
 * `--seed` rewrites the baseline from the current tree. It exists for phase
 * bootstrap ONLY — never use it to absorb a new violation.
 */
import { join } from "node:path";
import {
	compare_set,
	css_text,
	library_css,
	read_json,
	read_ui_sources,
	repo_root,
	seeding,
	type SourceFile,
	string_set_schema,
	strip_comments,
	write,
	write_json,
} from "./ui-ratchet";

const EXTS = [".css", ".astro"];
const CLASS_RE = /\.(-?[_a-zA-Z][\w-]*)/g;

/** Selector preludes of every rule (at-rule preludes and declarations excluded; nesting supported). */
export const selectors_of = (css: string): string[] => {
	const selectors: string[] = [];
	let start = 0;
	for (let i = 0; i < css.length; i += 1) {
		const char = css[i];
		if (char === "{") {
			const prelude = css.slice(start, i).trim();
			if (prelude !== "" && !prelude.startsWith("@")) selectors.push(prelude);
		}
		if (char === "{" || char === "}" || char === ";") start = i + 1;
	}
	return selectors;
};

/** Class names in a selector, ignoring `[attr=".x"]` / `:is("…")` string contents and `url(…)`. */
export const classes_in_selector = (selector: string): string[] => {
	const cleaned = selector.replace(/(["'])(?:\\.|(?!\1).)*\1/g, "").replace(/url\([^)]*\)/g, "");
	return [...cleaned.matchAll(CLASS_RE)].map((match) => match[1]);
};

export const classes_in_css = (css: string): Set<string> =>
	new Set(selectors_of(strip_comments(css, "css")).flatMap(classes_in_selector));

/** `file:.class` for every app selector touching a library class. */
export const collision_findings = (files: readonly SourceFile[], library_classes: ReadonlySet<string>): string[] =>
	[
		...new Set(
			files.flatMap((file) =>
				[...classes_in_css(css_text(file))]
					.filter((name) => library_classes.has(name))
					.map((name) => `${file.path}:.${name}`),
			),
		),
	].toSorted();

export const check_collisions = (
	files: readonly SourceFile[],
	library_classes: ReadonlySet<string>,
	baseline: readonly string[],
) => compare_set(collision_findings(files, library_classes), baseline);

export const library_classes = (): Set<string> =>
	new Set(
		["@f0rbit/ui/styles/components", "@f0rbit/ui/styles/utilities"].flatMap((spec) => [
			...classes_in_css(library_css(spec)),
		]),
	);

const baseline_path = join(import.meta.dir, "check-class-collisions.baseline.json");

const run = (): number => {
	const files = read_ui_sources(repo_root, EXTS);
	const library = library_classes();
	if (seeding()) {
		const findings = collision_findings(files, library);
		write_json(baseline_path, findings);
		write(`class-collision check: seeded ${String(findings.length)} finding(s) — phase bootstrap only`);
		return 0;
	}
	const baseline = read_json(baseline_path, string_set_schema);
	const report = check_collisions(files, library, baseline);
	if (report.added.length + report.stale.length === 0) {
		write(
			`class-collision check: ${String(files.length)} files vs ${String(library.size)} library classes, ${String(baseline.length)} baselined, 0 new`,
		);
		return 0;
	}
	write("class-collision check failed (scripts/check-class-collisions.baseline.json):");
	for (const key of report.added)
		write(`  NEW selector restyles library class ${key} — rename the app class or use the component`);
	for (const key of report.stale) write(`  STALE baseline entry ${key} no longer occurs — remove it`);
	return 1;
};

if (import.meta.main) process.exit(run());
