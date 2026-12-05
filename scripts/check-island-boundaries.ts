#!/usr/bin/env bun
/**
 * Deterministic island-boundary coverage checker (verification hardening 3.8c).
 *
 * Enumerates every `client:*` island across apps/{main,blog,media}, resolves
 * each directive's component to its source file, and fails when a target does
 * not import AND render `<IslandBoundary>` (packages/core/src/ui/
 * island-boundary.tsx) at its root — the SSR-truncation backstop every island
 * must be born with. Pure text parsing over `.astro` + `.tsx`/`.ts` files; no
 * build step, no dependencies.
 *
 * Skipped by design (cannot be wrapped here):
 * - `@f0rbit/ui` primitives (Badge/Button/Tabs/…) — leaf UI, no data fetching.
 * - `@devpad/core` components (DevpadHeader/DevpadFooter/DevpadAuth/
 *   AiProvenance) — core-owned surfaces, tracked separately.
 *
 * Wired into the gate by phase 3.9; run standalone with `bun scripts/check-island-boundaries.ts`.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DIRECTIVE_RE = /\bclient:(?:load|idle|visible|only|media)\b/g;
const OPEN_TAG_RE = /<([A-Za-z_$][\w$.]*)[^<>]*$/;
const EXTERNAL_SOURCE_PREFIXES = ["@f0rbit/ui", "@devpad/core"];
const APPS = ["main", "blog", "media"];
const SKIP_DIRS = new Set(["node_modules", "dist", ".astro", ".git"]);

export type IslandRef = {
	astro_file: string;
	component: string;
	line: number;
	source: string | null;
	resolved: string | null;
	external: boolean;
};

export type Violation = {
	astro_file: string;
	component: string;
	line: number;
	target: string;
	reason: string;
};

const walk = (dir: string, out: string[] = []): string[] => {
	for (const entry of readdirSync(dir)) {
		if (SKIP_DIRS.has(entry)) continue;
		const full = join(dir, entry);
		if (statSync(full).isDirectory()) walk(full, out);
		else if (full.endsWith(".astro")) out.push(full);
	}
	return out;
};

/** local name -> module source, for default + named (incl. `as` aliases) imports. */
const parse_imports = (content: string): Map<string, string> => {
	const map = new Map<string, string>();
	const record_named = (named: string, source: string) => {
		for (const raw of named.split(",")) {
			const spec = raw.trim();
			if (spec === "" || spec.startsWith("type ")) continue;
			const alias = spec.split(/\s+as\s+/).pop();
			if (alias) map.set(alias.trim(), source);
		}
	};
	const default_and_named =
		/import\s+(?:type\s+)?([A-Za-z_$][\w$]*)\s*(?:,\s*\{([\s\S]*?)\})?\s*from\s*["']([^"']+)["']/g;
	for (const match of content.matchAll(default_and_named)) {
		const [, default_name, , source] = match;
		const named = match.at(2);
		map.set(default_name, source);
		if (named !== undefined) record_named(named, source);
	}
	const named_only = /import\s*\{([\s\S]*?)\}\s*from\s*["']([^"']+)["']/g;
	for (const match of content.matchAll(named_only)) record_named(match[1], match[2]);
	return map;
};

/** The JSX tag whose opening tag the directive at `index` sits inside. */
const tag_for_directive = (content: string, index: number): string | null => {
	const match = OPEN_TAG_RE.exec(content.slice(0, index));
	return match === null ? null : match[1];
};

const resolve_source = (app_dir: string, astro_file: string, source: string): string | null => {
	const base = source.startsWith("@/")
		? join(app_dir, "src", source.slice(2))
		: source.startsWith(".")
			? resolve(dirname(astro_file), source)
			: null;
	if (base === null) return null;
	const candidates = [base, `${base}.tsx`, `${base}.ts`, join(base, "index.tsx"), join(base, "index.ts")];
	for (const candidate of candidates) {
		if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
	}
	return null;
};

export const collect_islands = (app_dir: string): IslandRef[] => {
	const islands: IslandRef[] = [];
	for (const astro_file of walk(app_dir)) {
		const content = readFileSync(astro_file, "utf8");
		const imports = parse_imports(content);
		for (const match of content.matchAll(DIRECTIVE_RE)) {
			const component = tag_for_directive(content, match.index);
			if (component === null) {
				islands.push({
					astro_file,
					component: "<unresolved tag>",
					line: content.slice(0, match.index).split("\n").length,
					source: null,
					resolved: null,
					external: false,
				});
				continue;
			}
			const source = imports.get(component) ?? null;
			const external = source !== null && EXTERNAL_SOURCE_PREFIXES.some((prefix) => source.startsWith(prefix));
			const resolved = source === null || external ? null : resolve_source(app_dir, astro_file, source);
			islands.push({
				astro_file,
				component,
				line: content.slice(0, match.index).split("\n").length,
				source,
				resolved,
				external,
			});
		}
	}
	return islands;
};

const boundary_wrapped = (target: string): boolean => {
	const content = readFileSync(target, "utf8");
	const imports_boundary = /\bIslandBoundary\b/.test(content) && /["'][^"']*island-boundary["']/.test(content);
	const renders_boundary = /<IslandBoundary\b/.test(content);
	return imports_boundary && renders_boundary;
};

export const violations_for_islands = (islands: IslandRef[]): Violation[] => {
	const violations: Violation[] = [];
	for (const island of islands) {
		if (island.external) continue;
		const target = island.resolved ?? island.source ?? "<unknown>";
		if (island.resolved === null) {
			violations.push({ ...island, target, reason: "target not resolvable from this import" });
			continue;
		}
		if (!boundary_wrapped(island.resolved)) {
			violations.push({ ...island, target, reason: "does not import+render <IslandBoundary>" });
		}
	}
	return violations;
};

export const check_islands = (app_dir: string): Violation[] => violations_for_islands(collect_islands(app_dir));

const repo_root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const write = (line: string) => process.stderr.write(`${line}\n`);

const run = (): number => {
	const results = APPS.map((app) => {
		const app_dir = join(repo_root, "apps", app);
		const islands = collect_islands(app_dir);
		return { islands, violations: violations_for_islands(islands) };
	});
	const checked = results.reduce((sum, result) => sum + result.islands.length, 0);
	const violations = results.flatMap((result) => result.violations);
	if (violations.length === 0) {
		write(`island-boundary check: ${String(checked)} islands checked, 0 violations`);
		return 0;
	}
	write(`island-boundary check: ${String(violations.length)} violation(s) of ${String(checked)} islands:`);
	for (const violation of violations) {
		write(
			`  ${relative(repo_root, violation.astro_file)}:${String(violation.line)} <${violation.component}> -> ${relative(repo_root, violation.target)}: ${violation.reason}`,
		);
	}
	return 1;
};

if (import.meta.main) process.exit(run());
