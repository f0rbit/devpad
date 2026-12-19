/**
 * Unit tests for src/pipelines-tidy.ts's pure helpers - the
 * pipeline-supersede ops verbs (task 1.5): duration parsing, the
 * stuck-run selection for `runs supersede-stale
 * --cancel-stuck-older-than`, the per-status grouping for the read-only
 * `runs stale` census, and the direct-orchestrator identity resolver.
 * The network paths live in src/commands/pipelines.ts and are not unit
 * tested (matching the existing CLI convention, see
 * pipelines-verify.test.ts).
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import {
	describe_run,
	format_age_ms,
	group_stale,
	in_flight_statuses,
	parse_duration,
	parse_run_time,
	resolve_tidy_http,
	run_age_ms,
	run_mode,
	select_stuck,
	type TidyRun,
} from "../../src/pipelines-tidy";

const NOW = Date.parse("2026-12-19T00:00:00.000Z");
const HOUR = 3_600_000;
const DAY = 86_400_000;

const iso = (ms_before_now: number): string => new Date(NOW - ms_before_now).toISOString();

const run = (overrides: Partial<TidyRun> = {}): TidyRun => ({
	id: "run_1",
	package_id: "pkg",
	kind: "deploy",
	status: "deploying",
	current_stage: "staging",
	version_set_id: "vs_1",
	commit_sha: null,
	created_at: iso(2 * DAY),
	...overrides,
});

describe("parse_duration", () => {
	test("accepts 30m|8h|7d", () => {
		expect(parse_duration("30m")).toEqual({ ok: true, value: 1_800_000 });
		expect(parse_duration("8h")).toEqual({ ok: true, value: 28_800_000 });
		expect(parse_duration("7d")).toEqual({ ok: true, value: 604_800_000 });
		expect(parse_duration("0m")).toEqual({ ok: true, value: 0 });
	});

	test("rejects garbage", () => {
		for (const raw of ["", "30", "m", "30x", "1.5h", "-5m", "30 s", "30s", "30min", "+7d", "1e3h"]) {
			const parsed = parse_duration(raw);
			expect(parsed.ok).toBe(false);
			if (!parsed.ok) expect(parsed.error).toContain("30m, 8h or 7d");
		}
	});
});

describe("parse_run_time", () => {
	test("parses ISO stamps as-is", () => {
		const stamp = "2026-01-01T12:34:56.789Z";
		expect(parse_run_time(stamp)).toBe(Date.parse(stamp));
	});

	test("reads the SQLite CURRENT_TIMESTAMP shape as UTC, not local time", () => {
		expect(parse_run_time("2026-01-01 12:34:56")).toBe(Date.parse("2026-01-01T12:34:56Z"));
	});

	test("returns NaN for garbage", () => {
		expect(Number.isNaN(parse_run_time("not a time"))).toBe(true);
		expect(Number.isNaN(parse_run_time(""))).toBe(true);
	});
});

describe("run_age_ms", () => {
	test("age from created_at", () => {
		expect(run_age_ms(run({ created_at: iso(HOUR) }), NOW)).toBe(HOUR);
	});

	test("a future created_at clamps to 0", () => {
		expect(run_age_ms(run({ created_at: iso(-HOUR) }), NOW)).toBe(0);
	});

	test("unparseable created_at yields NaN (never counted stale)", () => {
		expect(Number.isNaN(run_age_ms(run({ created_at: "junk" }), NOW))).toBe(true);
	});
});

describe("select_stuck", () => {
	test("keeps orchestrated non-terminal runs past the cutoff", () => {
		const stuck = select_stuck([run()], NOW, DAY);
		expect(stuck.map((r) => r.id)).toEqual(["run_1"]);
	});

	test("excludes external runs (commit_sha target)", () => {
		const external = run({ version_set_id: null, commit_sha: "a".repeat(40) });
		expect(select_stuck([external], NOW, DAY)).toEqual([]);
	});

	test("excludes young runs and the exact cutoff boundary", () => {
		const young = run({ created_at: iso(HOUR) });
		const boundary = run({ id: "run_boundary", created_at: iso(8 * HOUR) });
		expect(select_stuck([young, boundary], NOW, 8 * HOUR)).toEqual([]);
	});

	test("excludes terminal statuses, including superseded", () => {
		const terminal = ["completed", "rolled_back", "failed", "cancelled", "superseded"] as const;
		for (const status of terminal) {
			expect(select_stuck([run({ status })], NOW, DAY)).toEqual([]);
		}
	});

	test("keeps a stuck rolling_back run (still cancellable)", () => {
		const rolling = run({ kind: "rollback", status: "rolling_back" });
		expect(select_stuck([rolling], NOW, DAY).map((r) => r.id)).toEqual(["run_1"]);
	});

	test("orders stalest first", () => {
		const stuck = select_stuck(
			[run({ id: "newer", created_at: iso(2 * DAY) }), run({ id: "older", created_at: iso(9 * DAY) })],
			NOW,
			DAY,
		);
		expect(stuck.map((r) => r.id)).toEqual(["older", "newer"]);
	});
});

describe("group_stale", () => {
	test("groups non-terminal runs by status, stalest first", () => {
		const grouped = group_stale(
			[
				run({ id: "dep_b", status: "deploying", created_at: iso(2 * DAY) }),
				run({ id: "dep_a", status: "deploying", created_at: iso(5 * DAY) }),
				run({ id: "wait_1", status: "awaiting_approval" }),
			],
			NOW,
			DAY,
		);
		expect(grouped.map((g) => g.status)).toEqual(["deploying", "awaiting_approval"]);
		expect(grouped[0].runs.map((r) => r.id)).toEqual(["dep_a", "dep_b"]);
	});

	test("excludes terminal statuses including superseded, and young runs", () => {
		const grouped = group_stale(
			[
				run({ id: "sup", status: "superseded" }),
				run({ id: "done", status: "completed" }),
				run({ id: "young", created_at: iso(HOUR) }),
			],
			NOW,
			DAY,
		);
		expect(grouped).toEqual([]);
	});

	test("empty input groups to nothing", () => {
		expect(group_stale([], NOW, 0)).toEqual([]);
	});
});

describe("in_flight_statuses", () => {
	test("is exactly the non-terminal statuses (RUN_IN_FLIGHT's true set)", () => {
		expect(in_flight_statuses()).toEqual([
			"queued",
			"deploying",
			"unconfirmed",
			"baking",
			"awaiting_approval",
			"rolling_back",
		]);
	});
});

describe("resolve_tidy_http", () => {
	const env = {
		devpad_pipelines_url: "https://orchestrator.example",
		devpad_pipelines_token: "tok-devpad",
		pipelines_token: "tok-fallback",
	};

	test("resolves from the DEVPAD_* env", () => {
		const resolved = resolve_tidy_http({}, env);
		expect(resolved.ok).toBe(true);
		if (resolved.ok)
			expect(resolved.value).toEqual({ pipelines_url: "https://orchestrator.example", pipelines_token: "tok-devpad" });
	});

	test("falls back to PIPELINES_TOKEN when DEVPAD_PIPELINES_TOKEN is unset", () => {
		const resolved = resolve_tidy_http({}, { ...env, devpad_pipelines_token: undefined });
		expect(resolved.ok).toBe(true);
		if (resolved.ok) expect(resolved.value.pipelines_token).toBe("tok-fallback");
	});

	test("flags win over env", () => {
		const resolved = resolve_tidy_http({ orchestratorUrl: "https://flag.example", token: "tok-flag" }, env);
		expect(resolved.ok).toBe(true);
		if (resolved.ok)
			expect(resolved.value).toEqual({ pipelines_url: "https://flag.example", pipelines_token: "tok-flag" });
	});

	test("missing url or token fails", () => {
		expect(resolve_tidy_http({}, { pipelines_token: "tok" }).ok).toBe(false);
		expect(resolve_tidy_http({}, { devpad_pipelines_url: "https://x" }).ok).toBe(false);
		expect(resolve_tidy_http({}, { pipelines_token: "" }).ok).toBe(false);
	});
});

describe("format helpers", () => {
	test("run_mode distinguishes orchestrated from external", () => {
		expect(run_mode(run())).toBe("orchestrated");
		expect(run_mode(run({ version_set_id: null, commit_sha: "a".repeat(40) }))).toBe("external");
	});

	test("format_age_ms renders compact ages", () => {
		expect(format_age_ms(0)).toBe("0m");
		expect(format_age_ms(90_000)).toBe("1m");
		expect(format_age_ms(HOUR)).toBe("1h");
		expect(format_age_ms(HOUR + 60_000)).toBe("1h 1m");
		expect(format_age_ms(DAY)).toBe("1d");
		expect(format_age_ms(DAY + HOUR)).toBe("1d 1h");
		expect(format_age_ms(Number.NaN)).toBe("unknown");
	});

	test("describe_run carries id, package, kind, mode, stage and age", () => {
		const line = describe_run(run(), NOW);
		for (const part of ["run_1", "pkg", "deploy", "orchestrated", "staging", "2d"]) {
			expect(line).toContain(part);
		}
	});
});

// The published CLI starts with `// @bun` and bun re-reads such files as
// Latin-1: a non-ASCII runtime string prints as mojibake from the binary
// (see inbox-ascii.test.ts). Keep the new module ASCII-only too.
describe("pipelines-tidy runtime strings are ASCII-only", () => {
	test("src/pipelines-tidy.ts", () => {
		const NON_ASCII = /[^\t\r -~]/;
		const COMMENT_LINE = /^\s*(\/\/|\/\*|\*)/;
		const offending = readFileSync(join(import.meta.dir, "../../src/pipelines-tidy.ts"), "utf8")
			.split("\n")
			.map((line, index) => ({ line, number: index + 1 }))
			.filter(({ line }) => NON_ASCII.test(line) && !COMMENT_LINE.test(line))
			.map(({ number }) => number);
		expect(offending).toEqual([]);
	});
});
