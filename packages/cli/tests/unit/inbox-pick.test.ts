/**
 * devpad-inbox (task 3.3) — the picker's pure surface plus the fzf contract:
 * kind glyphs (ASCII fallback), age formatting, item lines, the numbered
 * prompt parsing (the fzf-absent fallback), state-file schema parsing, and
 * the `--expect` output contract through an injected process runner.
 */

import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ok } from "@f0rbit/corpus";
import { inbox_item, type InboxItem, type InboxItemKind, type InboxStateFile } from "@devpad/schema/inbox";
import {
	format_age,
	format_inbox_item,
	parse_pick_choice,
	parse_state_file,
	prompt_fzf,
	run_pick,
	should_use_ascii,
} from "../../src/inbox/pick";
import type { InboxGlueDeps, InboxGlueProcess } from "../../src/inbox/deps";

const NOW = Date.parse("2026-12-15T12:00:00.000Z");
const ISSUE = { type: "issue" as const, repo: "acme/widgets", number: 7 };

const parse_choice = (input: string) => parse_pick_choice(input, 3);

/** Build fixtures through the schema itself, so they stay wire-valid. */
const item = (kind: InboxItemKind, overrides: Record<string, unknown> = {}): InboxItem =>
	inbox_item.parse({
		key: "unblocked:task_1",
		project: { id: "p1", slug: "acme", repo: "acme/widgets" },
		task: { id: "task_1", title: "Fix the frobnicator", url: "/task/task_1" },
		autonomy: "notify",
		changed_at: "2026-12-15T11:45:00.000Z",
		kind,
		...(kind === "unmapped_repo"
			? { project: null, task: null, repo: "acme/widgets", open_count: 3, ...overrides }
			: {}),
		...(["issue_opened", "issue_reopened", "shipped"].includes(kind)
			? { issue: ISSUE, issue_url: "https://github.com/acme/widgets/issues/7", ...overrides }
			: {}),
		...overrides,
	});

const state_file = (items: InboxItem[]): InboxStateFile => ({
	version: 1,
	items,
	cursor: 41,
	counts: {
		total: items.length,
		needs_you: 1,
		by_repo: { "acme/widgets": items.length },
		by_workspace: {},
	},
	last_poll: "2026-12-15T11:59:00.000Z",
	last_error: null,
	auto: { in_flight: null, recent: [] },
	notify: { windows: {} },
});

const glyph_of = (kind: InboxItemKind, ascii: boolean): string =>
	format_inbox_item(item(kind), { ascii, now: NOW }).split(" ")[0];

describe("kind_glyph (via the formatter's first token)", () => {
	test("unicode set", () => {
		expect(glyph_of("unblocked", false)).toBe("▶");
		expect(glyph_of("issue_opened", false)).toBe("⊕");
		expect(glyph_of("issue_reopened", false)).toBe("↻");
		expect(glyph_of("needs_you", false)).toBe("!");
		expect(glyph_of("shipped", false)).toBe("✓");
		expect(glyph_of("unmapped_repo", false)).toBe("?");
	});

	test("ASCII-safe fallback set", () => {
		expect(glyph_of("unblocked", true)).toBe(">");
		expect(glyph_of("issue_opened", true)).toBe("+");
		expect(glyph_of("issue_reopened", true)).toBe("~");
		expect(glyph_of("needs_you", true)).toBe("!");
		expect(glyph_of("shipped", true)).toBe("=");
		expect(glyph_of("unmapped_repo", true)).toBe("?");
	});
});

describe("format_age", () => {
	test("buckets", () => {
		expect(format_age("2026-12-15T11:59:30.000Z", NOW)).toBe("30s");
		expect(format_age("2026-12-15T11:45:00.000Z", NOW)).toBe("15m");
		expect(format_age("2026-12-15T09:30:00.000Z", NOW)).toBe("2h");
		expect(format_age("2026-12-06T12:00:00.000Z", NOW)).toBe("9d");
	});

	test("garbage timestamps and clock skew degrade safely", () => {
		expect(format_age("not-a-date", NOW)).toBe("?");
		expect(format_age("2026-12-15T13:00:00.000Z", NOW)).toBe("0s");
	});
});

describe("format_inbox_item", () => {
	test("issue-backed kinds show repo#N", () => {
		expect(format_inbox_item(item("issue_opened"), { now: NOW })).toBe(
			"⊕ acme/widgets#7 Fix the frobnicator · acme · 15m",
		);
	});

	test("task-only kinds fall back to the project repo", () => {
		expect(format_inbox_item(item("unblocked"), { now: NOW })).toBe("▶ acme/widgets Fix the frobnicator · acme · 15m");
	});

	test("needs_you keeps its glyph; a missing project renders —", () => {
		expect(format_inbox_item(item("needs_you", { project: null }), { now: NOW })).toBe(
			"! — Fix the frobnicator · — · 15m",
		);
	});

	test("unmapped_repo is a repo listing, not a task", () => {
		expect(format_inbox_item(item("unmapped_repo"), { now: NOW })).toBe("? acme/widgets (3 open) · unmapped · 15m");
	});

	test("ASCII fallback replaces unicode glyphs only", () => {
		expect(format_inbox_item(item("shipped"), { ascii: true, now: NOW })).toBe(
			"= acme/widgets#7 Fix the frobnicator · acme · 15m",
		);
	});
});

describe("should_use_ascii", () => {
	test("UTF-8 locales use glyphs", () => {
		expect(should_use_ascii({ LANG: "en_US.UTF-8" })).toBe(false);
		expect(should_use_ascii({ LC_ALL: "C.UTF-8" })).toBe(false);
	});

	test("non-UTF-8 or unset locales fall back to ASCII", () => {
		expect(should_use_ascii({ LANG: "C" })).toBe(true);
		expect(should_use_ascii({})).toBe(true);
	});
});

describe("parse_pick_choice (the fzf-absent numbered prompt)", () => {
	test("a bare number opens", () => {
		expect(parse_choice("2")).toEqual(ok({ action: "open", index: 2 }));
	});

	test("o/a/d prefix and suffix forms", () => {
		expect(parse_choice("o2")).toEqual(ok({ action: "open", index: 2 }));
		expect(parse_choice("2o")).toEqual(ok({ action: "open", index: 2 }));
		expect(parse_choice("a3")).toEqual(ok({ action: "accept", index: 3 }));
		expect(parse_choice("3a")).toEqual(ok({ action: "accept", index: 3 }));
		expect(parse_choice("d1")).toEqual(ok({ action: "dismiss", index: 1 }));
		expect(parse_choice("1d")).toEqual(ok({ action: "dismiss", index: 1 }));
	});

	test("empty input and q quit", () => {
		expect(parse_choice("")).toEqual(ok(null));
		expect(parse_choice("  ")).toEqual(ok(null));
		expect(parse_choice("q")).toEqual(ok(null));
	});

	test("out of range and garbage are errors", () => {
		const bad = parse_choice("9");
		expect(bad.ok).toBe(false);
		if (!bad.ok) expect(bad.error).toContain("no item 9");
		expect(parse_choice("x").ok).toBe(false);
		expect(parse_choice("a0").ok).toBe(false);
	});
});

describe("parse_state_file", () => {
	test("parses a well-formed state file", () => {
		const parsed = parse_state_file(JSON.stringify(state_file([item("unblocked")])));
		expect(parsed.ok).toBe(true);
		if (parsed.ok) expect(parsed.value.counts.total).toBe(1);
	});

	test("garbage JSON and schema mismatches are errors, never throws", () => {
		const bad = parse_state_file("{not json");
		expect(bad.ok).toBe(false);
		const shape = parse_state_file(JSON.stringify({ version: 1 }));
		expect(shape.ok).toBe(false);
		if (!shape.ok) expect(shape.error).toContain("schema mismatch");
	});
});

/* ─── fzf contract through an injected runner ─────────────────────── */

const fake_process = (stdout: string, code = 0): InboxGlueProcess => ({
	which: async (name) => (name === "fzf" ? "/usr/bin/fzf" : null),
	run: async () => ok({ stdout, code }),
});

const lines_of = (items: InboxItem[]): string[] =>
	items.map((entry) => format_inbox_item(entry, { ascii: true, now: NOW }));

describe("prompt_fzf (--expect output contract)", () => {
	const items = [item("unblocked"), item("needs_you", { key: "needs_you:task_2" })];
	const lines = lines_of(items);

	test("plain enter opens the selection", async () => {
		expect(await prompt_fzf(lines, fake_process(`\n${lines[1]}\n`))).toEqual(ok({ action: "open", index: 2 }));
	});

	test("ctrl-a accepts, ctrl-d dismisses", async () => {
		expect(await prompt_fzf(lines, fake_process(`ctrl-a\n${lines[0]}\n`))).toEqual(ok({ action: "accept", index: 1 }));
		expect(await prompt_fzf(lines, fake_process(`ctrl-d\n${lines[0]}\n`))).toEqual(ok({ action: "dismiss", index: 1 }));
	});

	test("esc (exit 130) and empty output quit", async () => {
		expect(await prompt_fzf(lines, fake_process("", 130))).toEqual(ok(null));
		expect(await prompt_fzf(lines, fake_process("\n\n"))).toEqual(ok(null));
	});

	test("unknown selection is an error, not a wrong action", async () => {
		const choice = await prompt_fzf(lines, fake_process("\nnot a line\n"));
		expect(choice.ok).toBe(false);
	});
});

describe("run_pick against fake deps", () => {
	test("drives the chosen action through deps", async () => {
		const dir = await mkdtemp(path.join(tmpdir(), "devpad-inbox-pick-"));
		try {
			// an old changed_at keeps the day-bucketed age stable against Date.now()
			const old = "2020-01-01T00:00:00.000Z";
			const items = [
				item("issue_opened", { changed_at: old }),
				item("unblocked", { key: "unblocked:task_2", changed_at: old }),
			];
			const file = path.join(dir, "inbox.json");
			await writeFile(file, JSON.stringify(state_file(items)));
			const calls: string[] = [];
			const deps: InboxGlueDeps = {
				state_file_path: async () => ok(file),
				open: async (entry) => {
					calls.push(`open:${entry.key}`);
					return ok(undefined);
				},
				accept: async (key) => {
					calls.push(`accept:${key}`);
					return ok(undefined);
				},
				dismiss: async (key) => {
					calls.push(`dismiss:${key}`);
					return ok(undefined);
				},
				// the selection line is computed exactly the way run_pick renders it
				process: fake_process(`\n${format_inbox_item(items[1])}\n`),
			};
			const picked = await run_pick(deps);
			expect(picked.ok).toBe(true);
			expect(calls).toEqual(["open:unblocked:task_2"]);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	test("an unreadable state file is an error result, not a throw", async () => {
		const picked = await run_pick({
			state_file_path: async () => ok("/devpad-inbox/does-not-exist.json"),
			open: async () => ok(undefined),
			accept: async () => ok(undefined),
			dismiss: async () => ok(undefined),
		});
		expect(picked.ok).toBe(false);
		if (!picked.ok) expect(picked.error).toContain("cannot read state file");
	});
});
