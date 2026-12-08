import { Checkbox, Collapsible } from "@f0rbit/ui";
import { createResource, createSignal, For, Show } from "solid-js";
import { run_task } from "@/lib/run-task";
import { getClient } from "@/utils/client";
import { AsyncState, error_of } from "@devpad/core/ui";
import { useSettings } from "./use-settings";

type RedditSettingsData = {
	hidden_subreddits?: string[];
	hide_comments?: boolean;
	hide_nsfw?: boolean;
};

type Props = {
	accountId: string;
	settings: RedditSettingsData | null;
	onUpdate: () => void;
};

export default function RedditSettings(props: Props) {
	const { updateSetting } = useSettings(props.accountId, props.onUpdate);
	const [subredditUpdating, setSubredditUpdating] = createSignal<string | null>(null);

	const [subreddits] = createResource(async () => {
		const result = await getClient().media.connections.subreddits(props.accountId);
		if (!result.ok) return [];
		return result.value;
	});

	const hiddenSubreddits = () => new Set(props.settings?.hidden_subreddits ?? []);
	const hideComments = () => props.settings?.hide_comments ?? false;
	const hideNsfw = () => props.settings?.hide_nsfw ?? true;

	const toggleSubreddit = async (subreddit: string) => {
		setSubredditUpdating(subreddit);
		const hidden = new Set(hiddenSubreddits());

		if (hidden.has(subreddit)) {
			hidden.delete(subreddit);
		} else {
			hidden.add(subreddit);
		}

		await updateSetting<RedditSettingsData>("hidden_subreddits", Array.from(hidden), props.settings);
		setSubredditUpdating(null);
	};

	const toggleHideComments = () => {
		run_task(updateSetting<RedditSettingsData>("hide_comments", !hideComments(), props.settings), {
			component: "reddit-settings",
		});
	};

	const toggleHideNsfw = () => {
		run_task(updateSetting<RedditSettingsData>("hide_nsfw", !hideNsfw(), props.settings), {
			component: "reddit-settings",
		});
	};

	const visibleCount = () => {
		const allSubreddits = subreddits() ?? [];
		const hidden = hiddenSubreddits();
		return allSubreddits.filter((s: string) => !hidden.has(s)).length;
	};

	const triggerContent = (
		<>
			<span class="settings-title text-subtle text-sm font-medium">Reddit Settings</span>
			<Show when={subreddits()?.length} keyed>
				{(count) => (
					<span class="text-faint text-xs">
						({visibleCount()}/{count} subreddits visible)
					</span>
				)}
			</Show>
		</>
	);

	return (
		<Collapsible trigger={triggerContent}>
			<div class="settings-content">
				<div class="filter-toggles">
					<Checkbox checked={hideComments()} onChange={toggleHideComments} label="Hide comments (show posts only)" />
					<Checkbox checked={hideNsfw()} onChange={toggleHideNsfw} label="Hide NSFW content" />
				</div>

				<div class="stack stack-sm">
					<h6 class="text-subtle text-xs font-medium" style={{ "margin-top": "8px" }}>
						Subreddit Visibility
					</h6>
					<AsyncState
						loading={subreddits.loading}
						error={error_of(subreddits)}
						data={subreddits()}
						loadingFallback={<p class="text-faint text-sm">Loading subreddits...</p>}
						errorPrefix="Failed to load subreddits"
					>
						{(subredditList) => (
							<Show
								when={subredditList.length > 0}
								fallback={<p class="text-faint text-sm">No subreddits found yet. Refresh to fetch data.</p>}
							>
								<div class="repo-list">
									<For each={subredditList}>
										{(subreddit) => {
											const isHidden = () => hiddenSubreddits().has(subreddit);
											const isUpdating = () => subredditUpdating() === subreddit;
											return (
												<div class={`repo-item ${isHidden() ? "repo-hidden" : ""}`}>
													<Checkbox
														checked={!isHidden()}
														onChange={() => {
															run_task(toggleSubreddit(subreddit), { component: "reddit-settings" });
														}}
														disabled={isUpdating()}
														label={`r/${subreddit}`}
													/>
													<Show when={isHidden()}>
														<span class="text-faint text-xs">(hidden)</span>
													</Show>
												</div>
											);
										}}
									</For>
								</div>
							</Show>
						)}
					</AsyncState>
				</div>
			</div>
		</Collapsible>
	);
}
