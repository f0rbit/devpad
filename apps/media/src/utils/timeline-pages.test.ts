import { describe, expect, it } from "bun:test";
import { calculateDashboardStats } from "./analytics";
import { fetch_timeline_pages, MAX_TIMELINE_PAGES } from "./timeline-pages";
import type { ProfileTimelineResponse } from "./types";

const commit = (id: string, date: string) => ({
	id,
	platform: "github" as const,
	type: "commit" as const,
	timestamp: `${date}T12:00:00.000Z`,
	title: id,
	url: "https://example.test.invalid/c",
	payload: {
		type: "commit" as const,
		sha: id,
		message: id,
		repo: "o/r",
		branch: "main",
		additions: 0,
		deletions: 0,
		files_changed: 0,
	},
});

const page = (dates: string[], next_before: string | null): ProfileTimelineResponse => ({
	meta: {
		profile_id: "p",
		profile_slug: "p",
		profile_name: "p",
		generated_at: "2026-12-01T00:00:00.000Z",
		has_more: next_before !== null,
		next_before,
	},
	data: { groups: dates.map((date) => ({ date, items: [commit(`c-${date}`, date)] })) },
});

// A newest-first profile timeline: three pages of two dates each.
const PAGES: Record<string, ProfileTimelineResponse> = {
	first: page(["2026-12-06", "2026-12-05"], "2026-12-05"),
	"2026-12-05": page(["2026-12-04", "2026-12-03"], "2026-12-03"),
	"2026-12-03": page(["2026-12-02", "2026-12-01"], null),
};

const fake_api = () => {
	const calls: (string | undefined)[] = [];
	const fetch_page = (before: string | undefined) => {
		calls.push(before);
		return Promise.resolve({ ok: true as const, value: PAGES[before ?? "first"] });
	};
	return { calls, fetch_page };
};

describe("fetch_timeline_pages", () => {
	it("walks next_before until the timeline is exhausted", async () => {
		const api = fake_api();
		const result = await fetch_timeline_pages(api.fetch_page);
		expect(api.calls).toEqual([undefined, "2026-12-05", "2026-12-03"]);
		if (!result.ok) throw new Error("expected ok");
		expect(result.value.data.groups.map((g) => g.date)).toEqual([
			"2026-12-06",
			"2026-12-05",
			"2026-12-04",
			"2026-12-03",
			"2026-12-02",
			"2026-12-01",
		]);
		expect(result.value.meta.has_more).toBe(false);
		expect(calculateDashboardStats(result.value.data.groups).totalEntries).toBe(6);
	});

	it("stops at the page cap and keeps has_more so the totals stay honest", async () => {
		const api = fake_api();
		const result = await fetch_timeline_pages(api.fetch_page, 2);
		expect(api.calls).toEqual([undefined, "2026-12-05"]);
		if (!result.ok) throw new Error("expected ok");
		expect(result.value.data.groups).toHaveLength(4);
		expect(result.value.meta.has_more).toBe(true);
	});

	it("returns the first failure", async () => {
		const result = await fetch_timeline_pages(() => Promise.resolve({ ok: false as const, error: "down" }));
		expect(result).toEqual({ ok: false, error: "down" });
	});

	it("caps at a bounded number of pages by default", () => {
		expect(MAX_TIMELINE_PAGES).toBeLessThanOrEqual(10);
	});
});

describe("calculateDashboardStats", () => {
	it("counts every commit inside a commit group", () => {
		const groups = [
			{
				date: "2026-12-01",
				items: [
					{
						type: "commit_group" as const,
						repo: "o/r",
						branch: "main",
						date: "2026-12-01",
						commits: [commit("a", "2026-12-01"), commit("b", "2026-12-01")],
						total_additions: 0,
						total_deletions: 0,
						total_files_changed: 0,
					},
					commit("c", "2026-12-01"),
				],
			},
		];
		expect(calculateDashboardStats(groups).totalEntries).toBe(3);
	});
});
