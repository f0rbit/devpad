import { describe, expect, it } from "bun:test";
import { activityByWeek, dayAfter, maxDailyCount, platformDistribution } from "./analytics";
import type { ProfileStats } from "./types";

const stats = (overrides: Partial<ProfileStats["data"]> = {}): ProfileStats["data"] => ({
	total_entries: 4,
	active_days: 3,
	last_activity: "2026-12-10T12:00:00.000Z",
	platforms: [
		{ platform: "github", count: 3 },
		{ platform: "reddit", count: 1 },
	],
	content_types: [{ type: "commit", count: 4 }],
	// 2026-12-10 is a Thursday.
	activity: { since: "2025-12-05", until: "2026-12-10", days: { "2026-12-10": 2, "2026-12-07": 1, "2025-12-08": 1 } },
	...overrides,
});

describe("dashboard analytics over the stats endpoint", () => {
	it("platform shares are taken against every entry", () => {
		expect(platformDistribution(stats())).toEqual([
			{ platform: "github", count: 3, percentage: 75 },
			{ platform: "reddit", count: 1, percentage: 25 },
		]);
	});

	it("the heatmap is Monday-first weeks ending on the API's today", () => {
		const weeks = activityByWeek(stats().activity, 52);
		expect(weeks).toHaveLength(52);
		expect(weeks.at(-1)?.weekStart).toBe("2026-12-07");
		expect(weeks.at(-1)?.days.map((day) => day.date)).toEqual(["2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10"]);
		expect(weeks[0]?.weekStart).toBe("2025-12-15");
		expect(weeks.every((week, index) => index === 51 || week.days.length === 7)).toBe(true);

		const counts = Object.fromEntries(weeks.flatMap((week) => week.days.map((day) => [day.date, day.count])));
		expect(counts["2026-12-10"]).toBe(2);
		expect(counts["2026-12-07"]).toBe(1);
		expect(counts["2026-12-09"]).toBe(0);
	});

	it("the busiest day and the one-day cursor", () => {
		expect(maxDailyCount(stats().activity)).toBe(2);
		expect(maxDailyCount(stats({ activity: { since: "2025-12-05", until: "2026-12-10", days: {} } }).activity)).toBe(0);
		expect(dayAfter("2026-12-31")).toBe("2027-01-01");
	});
});
