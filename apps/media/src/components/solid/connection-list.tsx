import IslandBoundary from "@/lib/island-boundary";
import { Empty } from "@f0rbit/ui";
import { createResource, createSignal, For, Show } from "solid-js";
import { isServer } from "solid-js/web";
import { run_task } from "@/lib/run-task";
import { getClient } from "@/utils/client";
import type { ConnectionWithSettings, ProfileSummary } from "@/utils/types";
import PlatformCard from "./platform-card";
import type { Platform } from "./platform-setup-form";
import { ResourceState } from "@devpad/core/ui";

const ALL_PLATFORMS: Platform[] = ["github", "bluesky", "youtube", "devpad", "reddit", "twitter"];
const HIDDEN_PLATFORMS: Platform[] = ["bluesky", "youtube", "devpad"];
const PLATFORMS = ALL_PLATFORMS.filter((p) => !HIDDEN_PLATFORMS.includes(p));

type ConnectionListProps = {
	profileSlug?: string | null;
	initialProfiles?: ProfileSummary[];
	initialConnections?: ConnectionWithSettings[];
	/** Server-known devpad API origin for OAuth connect URLs (see `serverApiOrigin`). */
	apiOrigin?: string;
};

function NoProfileSelectedError() {
	return (
		<Empty title="no profile selected" description="Pick a profile from the menu above, or create one in profiles.">
			<a href="/connections" class="btn btn-secondary btn-sm">
				manage profiles
			</a>
		</Empty>
	);
}

export default function ConnectionList(props: ConnectionListProps) {
	return (
		<IslandBoundary component="ConnectionList">
			<ConnectionListContent {...props} />
		</IslandBoundary>
	);
}

function ConnectionListContent(props: ConnectionListProps) {
	const profileSlug = () => props.profileSlug ?? null;

	// Use initialProfiles directly - no need to refetch if we have SSR data
	const profileList = () => props.initialProfiles ?? [];

	const currentProfile = () => {
		const slug = profileSlug();
		const list = profileList();
		if (!slug) return null;
		return list.find((p) => p.slug === slug) ?? null;
	};

	const profileId = () => currentProfile()?.id ?? null;

	// Track whether we've done a client-side fetch yet
	const [hasFetched, setHasFetched] = createSignal(false);

	const [data, { refetch }] = createResource(
		() => {
			const id = profileId();
			// Can't fetch without a profile ID
			if (!id) return null;

			// Skip initial fetch if we have SSR data for this profile
			// (SSR data is valid when initialConnections exists and has items,
			// meaning the SSR fetched for the same profile)
			if (!hasFetched() && props.initialConnections && props.initialConnections.length > 0) {
				return null;
			}

			return id;
		},
		async (id) => {
			if (isServer) return [];
			setHasFetched(true);
			const result = await getClient().media.connections.list(id, { include_settings: true });
			if (!result.ok) throw new Error(result.error.message);
			return result.value;
		},
		{
			initialValue: props.initialConnections ?? [],
		},
	);

	const getConnection = (platform: Platform): ConnectionWithSettings | null => {
		return data().find((c) => c.platform === platform) ?? null;
	};

	const sortedPlatforms = () => {
		const accounts = data();

		return [...PLATFORMS].toSorted((a, b) => {
			const connA = accounts.find((c) => c.platform === a);
			const connB = accounts.find((c) => c.platform === b);

			if (connA && !connB) return -1;
			if (!connA && connB) return 1;

			if (connA && connB) {
				if (connA.is_active && !connB.is_active) return -1;
				if (!connA.is_active && connB.is_active) return 1;
			}

			return 0;
		});
	};

	const hasValidProfile = () => !!profileSlug() && !!currentProfile();

	return (
		<div class="stack">
			<Show when={!profileSlug()}>
				<NoProfileSelectedError />
			</Show>

			<Show when={profileSlug() && !currentProfile()}>
				<NoProfileSelectedError />
			</Show>

			<Show when={hasValidProfile()}>
				<ResourceState resource={data} loadingMessage="loading connections…" errorPrefix="couldn't load connections">
					{() => (
						<Show when={currentProfile()} keyed>
							{(profile) => (
								<For each={sortedPlatforms()}>
									{(platform) => (
										<PlatformCard
											platform={platform}
											profileId={profile.id}
											profileSlug={profile.slug}
											apiOrigin={props.apiOrigin ?? ""}
											connection={getConnection(platform)}
											onConnectionChange={() => {
												run_task(Promise.resolve(refetch()), { component: "connection-list", action: "refetch" });
											}}
										/>
									)}
								</For>
							)}
						</Show>
					)}
				</ResourceState>
			</Show>
		</div>
	);
}
