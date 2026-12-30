/**
 * Tests for lint:files / lint:changed. Git runs for real in a temp repo; the linters are recorded.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { run_lint } from "./lint-files";

let repo = "";

const git = (...args: string[]) => {
	const identity = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
	const isolation = ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"];
	const result = Bun.spawnSync(["git", ...identity, ...isolation, ...args], { cwd: repo, stderr: "pipe" });
	if (!result.success) expect(result.stderr.toString()).toBe("");
};

const write = (path: string, content = "export const a = 1;\n") => {
	mkdirSync(dirname(join(repo, path)), { recursive: true });
	writeFileSync(join(repo, path), content);
};

const commit = () => {
	git("add", "-A");
	git("commit", "-qm", "change");
};

const manifest = (dependencies: Record<string, string>) => `${JSON.stringify({ dependencies }, null, "\t")}\n`;

const run = (args: string[], status = 0) => {
	const commands: string[][] = [];
	const lines: string[] = [];
	const code = run_lint(args, {
		cwd: repo,
		exec: (command) => {
			commands.push(command);
			return status;
		},
		log: (line) => lines.push(line),
	});
	return { code, commands, output: lines.join("\n") };
};

const eslint_targets = (commands: string[][]): string[] => {
	const command = commands.find((entry) => entry[1] === "eslint") ?? [];
	return command.slice(command.indexOf("--no-warn-ignored") + 1).toSorted();
};

const full_lint = [["bun", "run", "lint:quiet"]];

beforeEach(() => {
	repo = realpathSync(mkdtempSync(join(tmpdir(), "lint-files-")));
	git("init", "-q");
	write("src/kept.ts");
	write("src/edited.ts");
	write("src/staged.ts");
	write("src/removed.ts");
	write("tsconfig.json", "{}\n");
	write("package.json", manifest({ zod: "1.0.0" }));
	commit();
	git("update-ref", "refs/remotes/origin/main", "HEAD");
});

afterEach(() => {
	rmSync(repo, { recursive: true, force: true });
});

describe("lint:files", () => {
	test("refuses to run with no paths", () => {
		const result = run([]);
		expect(result.code).toBe(2);
		expect(result.commands).toStrictEqual([]);
	});

	test("refuses a path that does not exist", () => {
		const result = run(["src/nope.ts"]);
		expect(result.code).toBe(2);
		expect(result.commands).toStrictEqual([]);
	});

	test("runs both linters errors-only on the given paths", () => {
		write("-dash.ts");
		const result = run(["src/kept.ts", "-dash.ts"]);
		expect(result.code).toBe(0);
		expect(result.commands.map((command) => command[1])).toStrictEqual(["oxlint", "eslint"]);
		expect(result.commands.every((command) => command.includes("--quiet"))).toBe(true);
		expect(eslint_targets(result.commands)).toStrictEqual(["./-dash.ts", "src/kept.ts"]);
	});

	test("stops at an oxlint failure and returns its status", () => {
		const result = run(["src/kept.ts"], 3);
		expect(result.code).toBe(3);
		expect(result.commands).toHaveLength(1);
	});
});

describe("lint:changed", () => {
	test("covers committed, staged, unstaged and untracked files, skipping deleted and unlintable ones", () => {
		write("src/committed.tsx");
		commit();
		write("src/staged.ts", "export const a = 2;\n");
		git("add", "src/staged.ts");
		write("src/edited.ts", "export const a = 2;\n");
		unlinkSync(join(repo, "src/removed.ts"));
		write("src/with space [id].ts");
		write("src/two\nlines.mjs");
		write("notes.md", "notes\n");
		write("packages/cli/tests/golden/fixture.ts");

		const result = run(["--changed"]);

		expect(result.code).toBe(0);
		expect(eslint_targets(result.commands)).toStrictEqual([
			"src/committed.tsx",
			"src/edited.ts",
			"src/staged.ts",
			"src/two\nlines.mjs",
			"src/with space [id].ts",
		]);
	});

	test("exits 0 with a message when nothing lintable changed", () => {
		write("notes.md", "notes\n");
		const result = run(["--changed"]);
		expect(result.code).toBe(0);
		expect(result.commands).toStrictEqual([]);
		expect(result.output).toContain("nothing lintable changed");
	});

	test("falls back to the full lint when a new eslint config appears", () => {
		write("eslint.config.ts");
		expect(run(["--changed"]).commands).toStrictEqual(full_lint);
	});

	test("falls back to the full lint when a tsconfig is deleted", () => {
		unlinkSync(join(repo, "tsconfig.json"));
		expect(run(["--changed"]).commands).toStrictEqual(full_lint);
	});

	test("falls back to the full lint when a lint dependency changes", () => {
		write("package.json", manifest({ zod: "1.0.0", eslint: "9.0.0" }));
		expect(run(["--changed"]).commands).toStrictEqual(full_lint);
	});

	test("stays scoped when an unrelated dependency changes", () => {
		write("package.json", manifest({ zod: "2.0.0" }));
		write("src/edited.ts", "export const a = 2;\n");
		expect(eslint_targets(run(["--changed"]).commands)).toStrictEqual(["src/edited.ts"]);
	});

	test("falls back to the full lint without origin/main", () => {
		git("update-ref", "-d", "refs/remotes/origin/main");
		expect(run(["--changed"]).commands).toStrictEqual(full_lint);
	});
});

describe("gate.sh arguments", () => {
	const gate = join(import.meta.dirname, "gate.sh");

	test.each([["--nope"], ["--quick --quick"], [""]])("rejects %j before running any step", (argument) => {
		const result = Bun.spawnSync(["bash", gate, argument], { cwd: repo, stdout: "pipe", stderr: "pipe" });
		expect(result.exitCode).toBe(2);
		expect(result.stderr.toString()).toContain("usage:");
		expect(result.stdout.toString()).toBe("");
	});
});
