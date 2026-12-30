/**
 * Errors-only lint of some files: `lint:files <paths...>` or `lint:changed`.
 */
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";

export type Exec = (command: string[], cwd: string) => number;

export type Deps = {
	cwd: string;
	exec: Exec;
	log: (line: string) => void;
};

const USAGE = "usage: bun run lint:files <path>...  |  bun run lint:changed";
const BASE_REF = "origin/main";
const GOLDEN = "packages/cli/tests/golden/";
const LINTABLE = /\.[cm]?[jt]sx?$/;
const LINT_CONFIG = /(^|\/)(eslint\.config\.[cm]?[jt]s|tsconfig[^/]*\.json|\.oxlintrc[^/]*\.json)$/;
const MANIFEST = /(^|\/)(package\.json|bun\.lock)$/;
const LINT_DEPENDENCY = /^[+-](?![+-]{2} ).*(eslint|oxlint|typescript|@f0rbit\/lint)/m;

const git = (cwd: string, args: string[]): string | null => {
	const result = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
	return result.success ? result.stdout.toString() : null;
};

const nul_list = (output: string | null): string[] => (output ?? "").split("\0").filter((entry) => entry !== "");

const is_file = (path: string): boolean => existsSync(path) && statSync(path).isFile();

const lint = (paths: string[], cwd: string, exec: Exec): number => {
	const targets = paths.map((path) => (path.startsWith("-") ? `./${path}` : path));
	const oxlint = exec(
		["bunx", "oxlint", "--quiet", "--no-error-on-unmatched-pattern", "--ignore-pattern", `${GOLDEN}**`, ...targets],
		cwd,
	);
	if (oxlint !== 0) return oxlint;
	return exec(["bunx", "eslint", "--quiet", "--no-warn-ignored", ...targets], cwd);
};

const lint_paths = (paths: string[], { cwd, exec, log }: Deps): number => {
	const missing = paths.filter((path) => !existsSync(resolve(cwd, path)));
	if (missing.length > 0) {
		log(`lint:files: no such path: ${missing.join(", ")}`);
		return 2;
	}
	return lint(paths, cwd, exec);
};

const full = (reason: string, root: string, { exec, log }: Deps): number => {
	log(`lint:changed: ${reason}; running the full lint:quiet.`);
	return exec(["bun", "run", "lint:quiet"], root);
};

const lint_changed = (deps: Deps): number => {
	const { cwd, exec, log } = deps;
	const root = git(cwd, ["rev-parse", "--show-toplevel"])?.trim();
	if (root === undefined) {
		log("lint:changed: not inside a git repository.");
		return 1;
	}

	const base = git(root, ["merge-base", "HEAD", BASE_REF])?.trim();
	if (base === undefined) return full(`no merge base with ${BASE_REF}`, root, deps);

	const tracked = git(root, ["diff", "--name-only", "--no-renames", "-z", base, "--"]);
	const untracked = git(root, ["ls-files", "--others", "--exclude-standard", "-z"]);
	if (tracked === null || untracked === null) return full("git could not list the changes", root, deps);

	const changed = [...new Set([...nul_list(tracked), ...nul_list(untracked)])].filter(
		(path) => !path.startsWith(GOLDEN),
	);

	const config = changed.find((path) => LINT_CONFIG.test(path));
	if (config !== undefined) return full(`${config} changed`, root, deps);

	const manifests = changed.filter((path) => MANIFEST.test(path));
	const manifest_diff =
		manifests.length === 0 ? "" : git(root, ["diff", "-U0", "--no-color", "--no-ext-diff", base, "--", ...manifests]);
	if (manifest_diff === null || LINT_DEPENDENCY.test(manifest_diff)) {
		return full("a lint dependency or lint script changed", root, deps);
	}

	const files = changed.filter((path) => LINTABLE.test(path) && is_file(resolve(root, path)));
	if (files.length === 0) {
		log("lint:changed: nothing lintable changed.");
		return 0;
	}

	log(`lint:changed: linting ${files.length.toString()} file(s).`);
	return lint(files, root, exec);
};

export const run_lint = (args: string[], deps: Deps): number => {
	if (args.length === 0) {
		deps.log(USAGE);
		return 2;
	}
	if (args.length === 1 && args[0] === "--changed") return lint_changed(deps);
	return lint_paths(args, deps);
};

const spawn: Exec = (command, cwd) => {
	const result = Bun.spawnSync(command, {
		cwd,
		stdio: ["inherit", "inherit", "inherit"],
		env: { ...process.env, NODE_OPTIONS: "--max-old-space-size=8192" },
	});
	return result.success ? 0 : result.exitCode || 1;
};

const log = (line: string) => {
	process.stderr.write(`${line}\n`);
};

if (import.meta.main) {
	process.exit(run_lint(Bun.argv.slice(2), { cwd: process.cwd(), exec: spawn, log }));
}
