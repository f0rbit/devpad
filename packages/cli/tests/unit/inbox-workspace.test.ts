/**
 * devpad-inbox (task 3.2) — workspace resolution, session naming and the
 * `{session}`/`{path}` template quoting (including injection attempts).
 * Pure functions; no filesystem access beyond the injected probe.
 */

import { describe, expect, test } from "bun:test";
import { INBOX_OPEN_COMMAND_DEFAULT, INBOX_OPEN_DETACHED_COMMAND_DEFAULT } from "@devpad/schema/inbox";
import { render_command, shell_quote } from "../../src/inbox/quoting";
import { resolve_workspace, session_name_for } from "../../src/inbox/workspace";

const ENV = { HOME: "/home/u" };
const always = (): boolean => true;

const config = (repo_roots: string[], repo_overrides: Record<string, string> = {}) => ({ repo_roots, repo_overrides });

const probe_first_root = (path: string): boolean => path === "/second/widgets" || path === "/first/other";

describe("session_name_for", () => {
	test("keeps plain basenames", () => {
		expect(session_name_for("/data/devpad")).toBe("devpad");
	});

	test("replaces tmux-format separators . and : with _", () => {
		expect(session_name_for("/data/my.repo")).toBe("my_repo");
		expect(session_name_for("/data/node:19")).toBe("node_19");
	});

	test("leaves spaces and quotes intact (quoting is the template layer's job)", () => {
		expect(session_name_for("/data/own dir")).toBe("own dir");
		expect(session_name_for("/data/o'brien")).toBe("o'brien");
	});
});

describe("resolve_workspace", () => {
	test("matches the first root whose child directory exists", () => {
		const resolved = resolve_workspace("acme/widgets", config(["/first", "/second"]), ENV, probe_first_root);
		expect(resolved).toEqual({ workspace: "/second/widgets", session: "widgets" });
	});

	test("an override wins over the roots, home-expanded", () => {
		const resolved = resolve_workspace(
			"acme/widgets",
			config(["/first"], { "acme/widgets": "~/elsewhere/widgets" }),
			ENV,
			always,
		);
		expect(resolved).toEqual({ workspace: "/home/u/elsewhere/widgets", session: "widgets" });
	});

	test("returns null when no root has the repo — there is NO implicit ~/dev", () => {
		// the probe answers true for the home layout the old tool would have assumed;
		// resolve_workspace must never even ask for it.
		const asked: string[] = [];
		const probe = (path: string): boolean => {
			asked.push(path);
			return path === "/home/u/dev/widgets";
		};
		const resolved = resolve_workspace("acme/widgets", config(["/data"]), ENV, probe);
		expect(resolved).toBeNull();
		expect(asked.every((path) => path.startsWith("/data/"))).toBeTrue();
	});

	test("unmapped repo names without an owner use the whole string", () => {
		const resolved = resolve_workspace("strays", config(["/data"]), ENV, (path) => path === "/data/strays");
		expect(resolved?.workspace).toBe("/data/strays");
	});

	test("~ as a root expands to HOME", () => {
		const resolved = resolve_workspace("acme/widgets", config(["~"]), ENV, (path) => path === "/home/u/widgets");
		expect(resolved?.workspace).toBe("/home/u/widgets");
	});
});

describe("shell quoting", () => {
	test("single-quotes ordinary values", () => {
		expect(shell_quote("/a b")).toBe("'/a b'");
	});

	test("escapes embedded single quotes", () => {
		expect(shell_quote("o'brien")).toBe(`'o'\\''brien'`);
	});

	test("injection attempts stay inert", () => {
		const rendered = render_command(INBOX_OPEN_COMMAND_DEFAULT, {
			session: `own'; rm -rf ~; echo '`,
			path: '/tmp/"$(touch /tmp/pwned)"',
		});
		// Every dangerous character sits inside a single-quoted region of the
		// generated command; the session's quotes are escaped as `'\''`.
		expect(rendered).toBe(`tmux new-session -A -s 'own'\\''; rm -rf ~; echo '\\''' -c '/tmp/"$(touch /tmp/pwned)"'`);
	});

	test("a session literally containing {path} is not re-substituted", () => {
		const rendered = render_command(INBOX_OPEN_DETACHED_COMMAND_DEFAULT, {
			session: "we{path}ird",
			path: "/data/x",
		});
		expect(rendered).toBe(`tmux new-session -d -s 'we{path}ird' -c '/data/x'`);
	});

	test("templates without {session} still render (tmux-sessionizer style)", () => {
		expect(render_command("tmux-sessionizer {path}", { session: "s", path: "/data/x" })).toBe(
			"tmux-sessionizer '/data/x'",
		);
	});
});
