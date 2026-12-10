import IslandBoundary from "@/lib/island-boundary";
import { type ApiClient, type ApiResult, ok } from "@devpad/api";
import { Empty, Section } from "@f0rbit/ui";
import { createResource, createSignal, Show } from "solid-js";
import { run_task } from "@/lib/run-task";
import {
	activityByWeek,
	dayAfter,
	getItemsForDate,
	getRecentItems,
	maxDailyCount,
	platformDistribution,
} from "@/utils/analytics";
import { getClient } from "@/utils/client";
import type { ProfileStats, TimelineEntry, TimelineGroup } from "@/utils/types";
import { ResourceState } from "@devpad/core/ui";
import ActivityChart, { ActivityPreview } from "./activity-chart";
import ContentTypeList from "./content-type-list";
import DashboardStats from "./dashboard-stats";
import PlatformDistribution from "./platform-distribution";
import RecentActivity from "./recent-activity";

/** Recent activity shows this many entries; the first timeline page only needs to hold them. */
export const RECENT_LIMIT = 5;

/** Totals from the stats endpoint, recent entries from the timeline's first page. */
export type DashboardData = {
	stats: ProfileStats["data"];
	recent: TimelineGroup[];
};

type DashboardProps = {
	profileSlug?: string | null;
	/** SSR data; `null` means the server fetch failed and the island fetches itself. */
	initialData?: DashboardData | null;
};

export const fetch_dashboard = async (client: ApiClient, slug: string): Promise<ApiResult<DashboardData>> => {
	const [stats, timeline] = await Promise.all([
		client.media.profiles.stats(slug),
		client.media.profiles.timeline(slug, { limit: RECENT_LIMIT }),
	]);
	if (!stats.ok) return stats;
	if (!timeline.ok) return timeline;
	return ok({ stats: stats.value.data, recent: timeline.value.data.groups });
};

export default function Dashboard(props: DashboardProps) {
	return (
		<IslandBoundary component="Dashboard">
			<DashboardRoot {...props} />
		</IslandBoundary>
	);
}

function DashboardRoot(props: DashboardProps) {
	const hasSSRData = props.initialData !== undefined && props.initialData !== null;

	const [data] = createResource(
		() => (hasSSRData ? null : props.profileSlug),
		async (slug): Promise<DashboardData | null> => {
			if (!slug) return null;
			const result = await fetch_dashboard(getClient(), slug);
			if (!result.ok) throw new Error(result.error.message);
			return result.value;
		},
		{ initialValue: props.initialData ?? undefined },
	);

	return (
		<div class="dashboard">
			<Show when={!props.profileSlug}>
				<Empty title="no profile selected" description="Pick a profile from the menu above to see its dashboard.">
					<a href="/connections" class="btn btn-secondary btn-sm">
						manage profiles
					</a>
				</Empty>
			</Show>

			<Show when={props.profileSlug} keyed>
				{(slug) => (
					<ResourceState resource={data} loadingMessage="loading dashboard…" errorPrefix="couldn't load the dashboard">
						{(loaded) => <DashboardContent slug={slug} data={loaded} />}
					</ResourceState>
				)}
			</Show>
		</div>
	);
}

type DayState = { date: string; items: TimelineEntry[] | null; failed: boolean };

function DashboardContent(props: { slug: string; data: DashboardData }) {
	const [day, setDay] = createSignal<DayState | null>(null);

	const stats = () => props.data.stats;
	const activity = () => activityByWeek(stats().activity, 52);
	const recentItems = () => getRecentItems(props.data.recent, RECENT_LIMIT);

	/** A picked day reads just that day from the timeline: `since` the day, `before` the next. */
	const load_day = async (date: string): Promise<void> => {
		const result = await getClient().media.profiles.timeline(props.slug, { since: date, before: dayAfter(date) });
		if (day()?.date !== date) return;
		setDay({ date, items: result.ok ? getItemsForDate(result.value.data.groups, date) : null, failed: !result.ok });
	};

	const handleDateSelect = (date: string) => {
		if (day()?.date === date) {
			setDay(null);
			return;
		}
		setDay({ date, items: null, failed: false });
		run_task(load_day(date), { component: "Dashboard", action: "load_day" });
	};

	return (
		<>
			<Show when={stats().total_entries === 0}>
				<Empty
					title="no activity yet"
					description="The dashboard fills in once a platform is connected; data syncs automatically every few minutes."
				>
					<a href="/connections" class="btn btn-primary btn-sm">
						connect platforms
					</a>
				</Empty>
			</Show>

			<Show when={stats().total_entries > 0}>
				<DashboardStats stats={stats()} />

				<Show when={activity().length > 0}>
					<Section
						title="activity"
						description="One square per day over the last year. Pick a day to see what happened."
					>
						<ActivityChart
							activity={activity()}
							onSelectDate={handleDateSelect}
							selectedDate={day()?.date ?? null}
							maxCount={maxDailyCount(stats().activity)}
						/>
						<Show when={day()} keyed>
							{(picked) => (
								<ActivityPreview
									date={picked.date}
									count={stats().activity.days[picked.date] ?? 0}
									items={picked.items}
									failed={picked.failed}
								/>
							)}
						</Show>
					</Section>
				</Show>

				<Show when={stats().platforms.length > 0}>
					<Section title="platforms">
						<PlatformDistribution platforms={platformDistribution(stats())} />
					</Section>
				</Show>

				<div class="dashboard-two-column">
					<Section title="content types">
						<ContentTypeList types={stats().content_types} />
					</Section>

					<Show when={recentItems().length > 0}>
						<Section title="recent activity">
							<RecentActivity items={recentItems()} />
						</Section>
					</Show>
				</div>
			</Show>
		</>
	);
}
