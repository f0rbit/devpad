/**
 * @module scripts/check-inarray-batched
 *
 * Regression gate for the D1 100-bound-param limit (production outage
 * 2026-12: `project_graph`'s unchunked `inArray(task_link.src_id, …)` 500'd
 * every canvas home past 99 tasks). Flags every `inArray(` call in
 * `packages/core/src/services/**` that is NOT inside a `batchedQuery` /
 * `batched_write` callback and does NOT carry an explicit
 * `// inarray-small: <reason>` marker on its own line or within the four
 * lines above it (multi-line drizzle chains; for provably-small lists —
 * fixed enums, per-entity diffs, already-manually-chunked loops).
 *
 * Pure core (`audit_source`) + thin CLI shell over a glob. Exit codes:
 * 0 clean, 1 violations. Scope deliberately covers `packages/core/src/services`
 * only — the orchestrator (`packages/pipelines/src`) has zero `inArray` sites
 * and the worker routes are audited manually (several legitimately build
 * WHERE fragments from request-bounded lists); extend the scope if either
 * starts growing `inArray` calls.
 */
import { ok, type Result } from "@f0rbit/corpus";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";
import ts from "typescript";

export type InArrayViolation = { file: string; line: number; message: string };

const MARKER = "inarray-small:";

const is_excluded = (relative_path: string): boolean =>
	relative_path === "batch.ts" || relative_path.includes("__tests__") || relative_path.endsWith(".test.ts");

/** Identifier names imported from a `batch` module (the chunking helpers). */
const batched_imports = (source_file: ts.SourceFile): Set<string> => {
	const names = new Set<string>();
	for (const statement of source_file.statements) {
		if (!ts.isImportDeclaration(statement)) continue;
		if (!statement.moduleSpecifier.getText().includes("batch")) continue;
		const clause = statement.importClause;
		if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings))
			for (const element of clause.namedBindings.elements) names.add(element.name.text);
	}
	return names;
};

const has_marker = (lines: readonly string[], start_line: number): boolean =>
	[0, 1, 2, 3, 4].some((offset) => {
		const line_index = start_line - offset;
		return line_index >= 0 && line_index < lines.length && (lines[line_index]?.includes(MARKER) ?? false);
	});

/** True when any enclosing call of `call` invokes a chunking helper. */
const inside_batched_call = (call: ts.CallExpression, batched: ReadonlySet<string>): boolean => {
	let current: ts.Node = call.parent;
	while (!ts.isSourceFile(current)) {
		if (ts.isCallExpression(current) && ts.isIdentifier(current.expression) && batched.has(current.expression.text))
			return true;
		current = current.parent;
	}
	return false;
};

export const audit_source = (file: string, source: string): InArrayViolation[] => {
	const source_file = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
	const batched = batched_imports(source_file);
	const lines = source.split("\n");
	const violations: InArrayViolation[] = [];
	const visit = (node: ts.Node): void => {
		if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "inArray") {
			const start_line = source_file.getLineAndCharacterOfPosition(node.getStart()).line;
			if (!inside_batched_call(node, batched) && !has_marker(lines, start_line)) {
				violations.push({
					file,
					line: start_line + 1,
					message: "inArray( outside batchedQuery/batched_write without an `// inarray-small: <reason>` marker",
				});
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(source_file);
	return violations;
};

const collect_sources = (services_dir: string): Result<Map<string, string>, string> => {
	const glob = new Glob("**/*.ts");
	const files = new Map<string, string>();
	for (const relative of glob.scanSync({ cwd: services_dir, onlyFiles: true })) {
		if (is_excluded(relative)) continue;
		files.set(relative, readFileSync(join(services_dir, relative), "utf8"));
	}
	if (files.size === 0) return { ok: false, error: `no source files found under ${services_dir}` };
	return ok(files);
};

const run_cli = (services_dir: string): number => {
	const files = collect_sources(services_dir);
	if (!files.ok) {
		process.stderr.write(`check-inarray-batched: ${files.error}\n`);
		return 1;
	}
	const violations = [...files.value.entries()].flatMap(([file, source]) => audit_source(file, source));
	for (const violation of violations)
		process.stdout.write(`FAIL ${violation.file}:${String(violation.line)} — ${violation.message}\n`);
	const summary =
		violations.length === 0
			? `check-inarray-batched: clean (${String(files.value.size)} files)`
			: `check-inarray-batched: ${String(violations.length)} violation(s) in ${String(new Set(violations.map((v) => v.file)).size)} file(s)`;
	process.stdout.write(`${summary}\n`);
	return violations.length > 0 ? 1 : 0;
};

const SERVICES_DIR = join(import.meta.dir, "..", "packages", "core", "src", "services");

if (import.meta.main) {
	process.exitCode = run_cli(SERVICES_DIR);
}
