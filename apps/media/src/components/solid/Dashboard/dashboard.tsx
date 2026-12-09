import IslandBoundary from "@/lib/island-boundary";
import { Empty, Section } from "@f0rbit/ui";
import { createResource, createSignal, Show } from "solid-js";
import {
	calculateActivityByWeek,
	calculateContentTypes,
	calculateDashboardStats,
	calculatePlatformDistribution,
	getItemsForDate,
	getRecentItems,
	type DashboardStats as Stats,
} from "@/utils/analytics";
import { getClient } from "@/utils/client";
import { fetch_timeline_pages } from "@/utils/timeline-pages";
import type { ProfileTimelineResponse } from "@/utils/types";
import { ResourceState } from "@devpad/core/ui";
import ActivityChart, { ActivityPreview } from "./activity-chart";
import ContentTypeList from "./content-type-list";
import DashboardStats from "./dashboard-stats";
import PlatformDistribution from "./platform-distribution";
import RecentActivity from "./recent-activity";

type DashboardProps = {
	profileSlug?: string | null;
	initialTimeline?: ProfileTimelineResponse | null;
};

export default function Dashboard(props: DashboardProps) {
	return (
		<IslandBoundary component="Dashboard">
			<DashboardRoot {...props} />
		</IslandBoundary>
	);
}

function DashboardRoot(props: DashboardProps) {
	// Check if SSR provided data (even if empty - that's valid SSR data)
	const hasSSRData = props.initialTimeline !== undefined;

	const [fetchTrigger] = createSignal(0);

	const [data] = createResource(
		() => {
			const trigger = fetchTrigger();
			const slug = props.profileSlug;

			// Skip initial fetch if we have SSR data (even empty means SSR succeeded)
			if (trigger === 0 && hasSSRData) {
				return null;
			}

			return slug;
		},
		async (slug): Promise<ProfileTimelineResponse | null> => {
			if (!slug) return null;
			const client = getClient();
			const result = await fetch_timeline_pages((before) =>
				client.media.profiles.timeline(slug, before ? { before } : undefined),
			);
			if (!result.ok) throw new Error(result.error.message);
			return result.value;
		},
		{
			initialValue: props.initialTimeline ?? undefined,
		},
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

			<Show when={props.profileSlug}>
				<ResourceState resource={data} loadingMessage="loading dashboard…" errorPrefix="couldn't load the dashboard">
					{(response) => <DashboardContent response={response} />}
				</ResourceState>
			</Show>
		</div>
	);
}

type DashboardContentProps = {
	response: ProfileTimelineResponse;
};

function DashboardContent(props: DashboardContentProps) {
	const [selectedDate, setSelectedDate] = createSignal<string | null>(null);

	const groups = () => props.response.data.groups;
	const stats = (): Stats => calculateDashboardStats(groups());
	const platforms = () => calculatePlatformDistribution(groups());
	const activity = () => calculateActivityByWeek(groups(), 52);
	const maxActivityCount = () => {
		let max = 0;
		for (const week of activity()) {
			for (const day of week.days) {
				if (day.count > max) max = day.count;
			}
		}
		return max;
	};
	const contentTypes = () => calculateContentTypes(groups());
	const recentItems = () => getRecentItems(groups(), 5);
	const selectedDateItems = () => {
		const date = selectedDate();
		if (!date) return [];
		return getItemsForDate(groups(), date);
	};

	const handleDateSelect = (date: string) => {
		// Toggle selection
		if (selectedDate() === date) {
			setSelectedDate(null);
		} else {
			setSelectedDate(date);
		}
	};

	return (
		<>
			<Show when={stats().totalEntries === 0}>
				<Empty
					title="no activity yet"
					description="The dashboard fills in once a platform is connected; data syncs automatically every few minutes."
				>
					<a href="/connections" class="btn btn-primary btn-sm">
						connect platforms
					</a>
				</Empty>
			</Show>

			<Show when={stats().totalEntries > 0}>
				<DashboardStats stats={stats()} partial={props.response.meta.has_more} />

				<Show when={activity().length > 0}>
					<Section
						title="activity"
						description="One square per day over the last year. Pick a day to see what happened."
					>
						<ActivityChart
							activity={activity()}
							onSelectDate={handleDateSelect}
							selectedDate={selectedDate()}
							maxCount={maxActivityCount()}
						/>
						<Show when={selectedDate()} keyed>
							{(date) => <ActivityPreview date={date} items={selectedDateItems()} />}
						</Show>
					</Section>
				</Show>

				<Show when={platforms().length > 0}>
					<Section title="platforms">
						<PlatformDistribution platforms={platforms()} />
					</Section>
				</Show>

				<Show when={contentTypes().length > 0 || recentItems().length > 0}>
					<div class="dashboard-two-column">
						<Show when={contentTypes().length > 0}>
							<Section title="content types">
								<ContentTypeList types={contentTypes()} />
							</Section>
						</Show>

						<Show when={recentItems().length > 0}>
							<Section title="recent activity">
								<RecentActivity items={recentItems()} />
							</Section>
						</Show>
					</div>
				</Show>
			</Show>
		</>
	);
}
