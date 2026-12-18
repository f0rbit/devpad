import { describe, expect, test } from "bun:test";
import type { TaskIssueRead, UpstreamBlocker } from "@devpad/schema";
import {
	type IssueGlyphKind,
	UPSTREAM_STALE_DAYS,
	issue_glyph,
	issue_state_text,
	issue_tooltip,
	short_ref,
	upstream_days,
	upstream_view,
} from "./github-issue";

const DAY_MS = 24 * 60 * 60 * 1000;

const issue = (over: Partial<TaskIssueRead>): TaskIssueRead => ({
	repo: "f0rbit/ui",
	number: 23,
	url: "https://github.com/f0rbit/ui/issues/23",
	state: "open",
	state_reason: null,
	labels: [],
	comments: 3,
	author_login: null,
	trusted_author: true,
	autonomy: "notify",
	complete_on: "closed",
	detached: false,
	...over,
});

const blocker = (over: Partial<UpstreamBlocker>): UpstreamBlocker => ({
	task_id: "task_1",
	repo: "f0rbit/ui",
	number: 23,
	url: "https://github.com/f0rbit/ui/issues/23",
	state: "open",
	state_reason: null,
	complete_on: "closed",
	linked_at: new Date(Date.now() - 5 * DAY_MS).toISOString(),
	...over,
});

const NOW = new Date("2026-12-16T12:00:00Z");
const linked_days_before = (days: number): string => new Date(NOW.getTime() - days * DAY_MS).toISOString();

describe("issue_glyph", () => {
	test.each<[TaskIssueRead, IssueGlyphKind]>([
		[issue({ state: "open" }), "open"],
		[issue({ state: "closed", state_reason: "completed" }), "closed"],
		[issue({ state: "closed", state_reason: null }), "closed"],
		[issue({ state: "closed", state_reason: "not_planned" }), "not_planned"],
		[issue({ state: "open", detached: true }), "detached"],
		[issue({ state: "closed", state_reason: "not_planned", detached: true }), "detached"],
	])("%p → %p", (input, expected) => {
		expect(issue_glyph(input)).toBe(expected);
	});
});

describe("short_ref", () => {
	test("drops the owner when it matches the context", () => {
		expect(short_ref("f0rbit/ui", 23, "f0rbit")).toBe("ui#23");
	});
	test("keeps the owner when it differs from the context", () => {
		expect(short_ref("someone/ui", 23, "f0rbit")).toBe("someone/ui#23");
	});
	test("an unknown context owner still drops the owner (the tooltip carries the full ref)", () => {
		expect(short_ref("f0rbit/ui", 23, null)).toBe("ui#23");
	});
	test("a repo without a slash is used as-is", () => {
		expect(short_ref("ui", 23, null)).toBe("ui#23");
	});
});

describe("issue_state_text / issue_tooltip", () => {
	test("states read open / closed / not planned / detached", () => {
		expect(issue_state_text(issue({ state: "open" }))).toBe("open");
		expect(issue_state_text(issue({ state: "closed", state_reason: "completed" }))).toBe("closed");
		expect(issue_state_text(issue({ state: "closed", state_reason: "not_planned" }))).toBe("not planned");
		expect(issue_state_text(issue({ state: "open", detached: true }))).toBe("detached");
	});
	test("the tooltip carries the full ref, state and comment count", () => {
		expect(issue_tooltip(issue({}))).toBe("f0rbit/ui#23 · open · 3 comments");
	});
	test("detached tasks read 'no longer synced'", () => {
		expect(issue_tooltip(issue({ detached: true }))).toBe("no longer synced");
	});
});

describe("upstream_days", () => {
	test("floors whole days since the link", () => {
		expect(upstream_days(blocker({ linked_at: linked_days_before(20) }), NOW)).toBe(20);
		expect(upstream_days(blocker({ linked_at: linked_days_before(20.9) }), NOW)).toBe(20);
	});
});

describe("upstream_view", () => {
	test("an open wait inside the threshold is info with no label on day 0", () => {
		const view = upstream_view(blocker({ linked_at: linked_days_before(0) }), NOW);
		expect(view).toMatchObject({ ref: "ui#23", label: "", tone: "info", days: 0 });
	});

	test("a fresh open wait shows its day count at info tone", () => {
		const view = upstream_view(blocker({ linked_at: linked_days_before(3) }), NOW);
		expect(view).toMatchObject({ ref: "ui#23", label: "3d", tone: "info", days: 3 });
	});

	test("the 13/14-day boundary", () => {
		expect(upstream_view(blocker({ linked_at: linked_days_before(13) }), NOW).tone).toBe("info");
		expect(upstream_view(blocker({ linked_at: linked_days_before(14) }), NOW).tone).toBe("warning");
		expect(upstream_view(blocker({ linked_at: linked_days_before(20) }), NOW)).toMatchObject({
			label: "20d",
			tone: "warning",
		});
	});

	test("a closed released-mode blocker reads 'awaiting release' at info tone, however old", () => {
		const view = upstream_view(
			blocker({
				state: "closed",
				state_reason: "completed",
				complete_on: "released",
				linked_at: linked_days_before(60),
			}),
			NOW,
		);
		expect(view).toMatchObject({ label: "awaiting release", tone: "info", full_ref: "f0rbit/ui#23" });
	});

	test("a closed plain-mode blocker is quiet info with its day label", () => {
		const view = upstream_view(
			blocker({ state: "closed", state_reason: "completed", linked_at: linked_days_before(5) }),
			NOW,
		);
		expect(view).toMatchObject({ label: "5d", tone: "info" });
	});

	test("the context owner shortens same-owner repos and keeps foreign ones full", () => {
		expect(upstream_view(blocker({ repo: "f0rbit/ui" }), NOW, "f0rbit").ref).toBe("ui#23");
		expect(upstream_view(blocker({ repo: "someone/ui" }), NOW, "f0rbit").ref).toBe("someone/ui#23");
	});

	test("UPSTREAM_STALE_DAYS is 14", () => {
		expect(UPSTREAM_STALE_DAYS).toBe(14);
	});
});
