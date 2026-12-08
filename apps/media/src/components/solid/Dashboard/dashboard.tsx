import IslandBoundary from "@/lib/island-boundary";
import { Empty } from "@f0rbit/ui";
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
			const result = await getClient().media.profiles.timeline(slug);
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
				<Empty
					title="No profile selected"
					description="Select a profile from the dropdown above to view your dashboard."
				>
					<a href="/connections" class="btn btn-primary">
						Manage Profiles
					</a>
				</Empty>
			</Show>

			<Show when={props.profileSlug}>
				<ResourceState resource={data} loadingMessage="Loading dashboard..." errorPrefix="Failed to load dashboard">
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
					title="No activity data yet"
					description="Your dashboard will show analytics once you connect platforms and run a sync."
				>
					<a href="/connections" class="btn btn-primary">
						Connect Platforms
					</a>
					<p class="text-sm text-faint" style={{ "margin-top": "1rem" }}>
						Data syncs automatically every 5 minutes.
					</p>
				</Empty>
			</Show>

			<Show when={stats().totalEntries > 0}>
				<section class="dashboard-section">
					<DashboardStats stats={stats()} />
				</section>

				<Show when={activity().length > 0}>
					<section class="dashboard-section" style={{ display: "flex", "align-items": "center" }}>
						<h3>Activity</h3>
						<ActivityChart
							activity={activity()}
							onSelectDate={handleDateSelect}
							selectedDate={selectedDate()}
							maxCount={maxActivityCount()}
						/>
						<Show when={selectedDate()} keyed>
							{(date) => <ActivityPreview date={date} items={selectedDateItems()} />}
						</Show>
					</section>
				</Show>

				<Show when={platforms().length > 0}>
					<section class="dashboard-section">
						<h3>Platforms</h3>
						<PlatformDistribution platforms={platforms()} />
					</section>
				</Show>

				<Show when={contentTypes().length > 0 || recentItems().length > 0}>
					<div class="dashboard-two-column">
						<Show when={contentTypes().length > 0}>
							<section class="dashboard-section">
								<h3>Content Types</h3>
								<ContentTypeList types={contentTypes()} />
							</section>
						</Show>

						<Show when={recentItems().length > 0}>
							<section class="dashboard-section">
								<h3>Recent Activity</h3>
								<RecentActivity items={recentItems()} />
							</section>
						</Show>
					</div>
				</Show>
			</Show>
		</>
	);
}
