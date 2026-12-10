import type { CommitGroup, Platform, ProfileStats, TimelineGroup, TimelineItem } from "@/utils/types";

export type PlatformCount = {
	platform: Platform;
	count: number;
	percentage: number;
};

export type DailyActivity = {
	date: string;
	count: number;
};

export type WeeklyActivity = {
	weekStart: string;
	days: DailyActivity[];
};

type TimelineEntry = TimelineItem | CommitGroup;

const DAY_MS = 86_400_000;

const toPercentage = (count: number, total: number): number => (total === 0 ? 0 : Math.round((count / total) * 100));

/** The API's per-platform counts with each one's share of all entries. */
export const platformDistribution = (stats: ProfileStats["data"]): PlatformCount[] =>
	stats.platforms.map(({ platform, count }) => ({
		platform,
		count,
		percentage: toPercentage(count, stats.total_entries),
	}));

const dayKey = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/**
 * The heatmap grid: Monday-first weeks ending on `until` (the API's UTC today), `weeks` long,
 * with each day's count from the API's activity map. Days after `until` are left off.
 */
export function activityByWeek(activity: ProfileStats["data"]["activity"], weeks = 52): WeeklyActivity[] {
	const until_ms = Date.parse(`${activity.until}T00:00:00.000Z`);
	const monday_offset = (new Date(until_ms).getUTCDay() + 6) % 7;
	const start_ms = until_ms - ((weeks - 1) * 7 + monday_offset) * DAY_MS;

	return Array.from({ length: weeks }, (_, week) => {
		const days = Array.from({ length: 7 }, (_day, day) => start_ms + (week * 7 + day) * DAY_MS)
			.filter((ms) => ms <= until_ms)
			.map((ms) => ({ date: dayKey(ms), count: activity.days[dayKey(ms)] ?? 0 }));
		return { weekStart: days[0]?.date ?? "", days };
	}).filter((week) => week.days.length > 0);
}

export const maxDailyCount = (activity: ProfileStats["data"]["activity"]): number =>
	Math.max(0, ...Object.values(activity.days));

/** The exclusive `before` cursor that pages the timeline to one day. */
export const dayAfter = (date: string): string => dayKey(Date.parse(`${date}T00:00:00.000Z`) + DAY_MS);

const flattenGroups = (groups: TimelineGroup[]): TimelineEntry[] => groups.flatMap((g) => g.items);

export const getRecentItems = (groups: TimelineGroup[], limit = 5): TimelineEntry[] =>
	flattenGroups(groups).slice(0, limit);

export const getItemsForDate = (groups: TimelineGroup[], date: string): TimelineEntry[] =>
	flattenGroups(groups.filter((group) => group.date === date));
