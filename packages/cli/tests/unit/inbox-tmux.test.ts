/**
 * devpad-inbox (task 3.3) — the published tmux glue's pure surface: snippet
 * generation (default + custom bind key), XDG config path resolution, the
 * `source-file` line quoting, install, and the plan's acceptance check
 * (`devpad inbox tmux --print | tmux -f /dev/stdin …`) approximated by
 * spawning a throwaway tmux server when tmux is on PATH.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	install_tmux_snippet,
	parse_bind_key,
	quote_tmux_path,
	tmux_config_path,
	tmux_snippet,
	tmux_source_line,
} from "../../src/inbox/tmux";

describe("tmux_snippet", () => {
	test("default key and the two daemon-set session options", () => {
		const snippet = tmux_snippet();
		expect(snippet.ok).toBe(true);
		if (!snippet.ok) return;
		expect(snippet.value).toContain('set -g @devpad_inbox_segment "#{?#{@devpad_inbox_needs_you},');
		expect(snippet.value).toContain("#{?#{@devpad_inbox_n},");
		expect(snippet.value).toContain("#{E:@devpad_inbox_segment}");
		expect(snippet.value).toContain('bind i display-popup -E -w 80% -h 60% "devpad inbox pick"');
	});

	test("shows nothing when both counts are zero/unset", () => {
		const snippet = tmux_snippet();
		if (!snippet.ok) return;
		// the segment variable's else-branch is empty: outer else → inner else → ""
		expect(snippet.value).toContain('#[fg=colour245]*#{@devpad_inbox_n}#[default] ,}}"');
	});

	test("no comma inside a #[...] style block (it would split the conditional)", () => {
		const snippet = tmux_snippet();
		if (!snippet.ok) return;
		const line = snippet.value.split("\n").find((l) => l.startsWith("set -g @devpad_inbox_segment")) ?? "";
		const styles = line.match(/#\[[^\]]*\]/g) ?? [];
		expect(styles.length).toBeGreaterThan(0);
		for (const style of styles) expect(style).not.toContain(",");
	});

	test("custom bind key", () => {
		const snippet = tmux_snippet({ key: "x" });
		expect(snippet.ok).toBe(true);
		if (!snippet.ok) return;
		expect(snippet.value).toContain("bind x display-popup");
		expect(snippet.value).not.toContain("bind i ");
	});

	test("rejects keys that could inject tmux commands", () => {
		expect(parse_bind_key("; kill-server").ok).toBe(false);
		expect(parse_bind_key("i extra").ok).toBe(false);
		expect(parse_bind_key("").ok).toBe(false);
	});

	test("accepts the documented key families", () => {
		for (const key of ["i", "9", "C-a", "M-x", "F1", "F12"]) {
			expect(parse_bind_key(key).ok).toBe(true);
		}
		expect(parse_bind_key(" C-a ").ok).toBe(true);
	});

	test("does not overwrite status-right", () => {
		const snippet = tmux_snippet();
		if (!snippet.ok) return;
		// the comment documents the append pattern; no executable status-right line
		const overwrites = snippet.value
			.split("\n")
			.some((line) => !line.trimStart().startsWith("#") && line.includes("set -g status-right"));
		expect(overwrites).toBe(false);
		expect(snippet.value).toContain("#{E:@devpad_inbox_segment}");
	});
});

describe("tmux_config_path", () => {
	test("XDG_CONFIG_HOME wins", () => {
		expect(tmux_config_path({ XDG_CONFIG_HOME: "/xdg", HOME: "/h" })).toBe("/xdg/devpad/tmux.conf");
	});

	test("falls back to $HOME/.config", () => {
		expect(tmux_config_path({ HOME: "/h" })).toBe("/h/.config/devpad/tmux.conf");
	});

	test("blank XDG_CONFIG_HOME is ignored", () => {
		expect(tmux_config_path({ XDG_CONFIG_HOME: "  ", HOME: "/h" })).toBe("/h/.config/devpad/tmux.conf");
	});
});

describe("tmux_source_line", () => {
	test("plain path passes through unquoted", () => {
		expect(tmux_source_line("/home/u/.config/devpad/tmux.conf")).toBe("source-file /home/u/.config/devpad/tmux.conf");
	});

	test("paths with spaces or quotes are quoted", () => {
		expect(quote_tmux_path("/my stuff/tmux.conf")).toBe('"/my stuff/tmux.conf"');
		expect(quote_tmux_path('/a"b')).toBe('"/a\\"b"');
	});
});

describe("install_tmux_snippet", () => {
	test("creates the directory and writes the snippet", async () => {
		const dir = await mkdtemp(path.join(tmpdir(), "devpad-inbox-tmux-"));
		try {
			const file = path.join(dir, "nested", "devpad", "tmux.conf");
			const snippet = tmux_snippet({ key: "i" });
			if (!snippet.ok) return;
			const written = await install_tmux_snippet(file, snippet.value);
			expect(written.ok).toBe(true);
			expect(await readFile(file, "utf8")).toContain("bind i display-popup");
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});

describe("the snippet parses in a throwaway tmux server", () => {
	const tmux = Bun.which("tmux");
	const parse_test = test.skipIf(tmux === null);

	// The socket lives in our own directory, so removing it leaves nothing in
	// /tmp/tmux-<uid>. `/tmp` keeps the path under the unix socket length limit.
	let dir: string | null = null;

	afterAll(async () => {
		if (dir === null) return;
		if (tmux !== null) Bun.spawnSync(["tmux", "-S", path.join(dir, "sock"), "kill-server"]);
		await rm(dir, { recursive: true, force: true });
	});

	parse_test("tmux -S <tmpsocket> -f <tmpfile> start-server ; kill-server", async () => {
		dir = await mkdtemp("/tmp/devpad-inbox-tmux-parse-");
		const snippet = tmux_snippet();
		if (!snippet.ok) return;
		const file = path.join(dir, "tmux.conf");
		await writeFile(file, `${snippet.value}\n`);
		const socket = path.join(dir, "sock");
		const parse = Bun.spawn(["tmux", "-S", socket, "-f", file, "start-server", ";", "kill-server"], {
			stdout: "pipe",
			stderr: "pipe",
		});
		const code = await parse.exited;
		const stderr = await new Response(parse.stderr).text();
		expect(code).toBe(0);
		expect(stderr).not.toMatch(/error|unknown command|bad/i);
	});
});
