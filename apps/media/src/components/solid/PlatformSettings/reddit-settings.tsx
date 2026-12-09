import { AsyncState, error_of, SettingRow } from "@devpad/core/ui";
import { Toggle } from "@f0rbit/ui";
import { createResource, createSignal, For, Show } from "solid-js";
import { getClient } from "@/utils/client";
import { SettingToggle, SettingsGroup } from "./setting-toggle";
import { type SettingsProps, type SettingValue, use_connection_settings } from "./use-settings";

const DEFAULTS = { hide_comments: false, hide_nsfw: true, hidden_subreddits: [] };

const HIDDEN = "hidden_subreddits";

const toggled = (current: SettingValue, subreddit: string): string[] => {
	const hidden = Array.isArray(current) ? current : [];
	return hidden.includes(subreddit) ? hidden.filter((name) => name !== subreddit) : [...hidden, subreddit];
};

export default function RedditSettings(props: SettingsProps) {
	const settings = use_connection_settings(props, DEFAULTS, "reddit-settings");

	const [subreddits] = createResource(async () => {
		const result = await getClient().media.connections.subreddits(props.accountId);
		if (!result.ok) throw new Error(result.error.message);
		return result.value;
	});

	// The list is one setting, so only the row last toggled shows the spinner while it saves.
	const [last, setLast] = createSignal<string | null>(null);
	const hidden = () => new Set(settings.list(HIDDEN));
	const shownCount = (all: string[]) => all.filter((name) => !hidden().has(name)).length;

	return (
		<>
			<SettingsGroup title="what this account shows">
				<SettingToggle settings={settings} name="hide_comments" label="hide comments" description="Show posts only." />
				<SettingToggle settings={settings} name="hide_nsfw" label="hide nsfw content" />
			</SettingsGroup>

			<AsyncState
				loading={subreddits.loading}
				error={error_of(subreddits)}
				data={subreddits()}
				loadingFallback={<p class="text-faint text-sm">loading subreddits…</p>}
				errorPrefix="couldn't load subreddits"
			>
				{(all) => (
					<SettingsGroup
						title={
							all.length > 0 ? `subreddits · ${String(shownCount(all))} of ${String(all.length)} shown` : "subreddits"
						}
					>
						<Show
							when={all.length > 0}
							fallback={<p class="text-faint text-sm">No subreddits yet. Refresh to fetch them.</p>}
						>
							<Show when={settings.error(HIDDEN)}>
								{(message) => (
									<p class="resource-error text-xs" role="alert">
										couldn't save, reverted · {message()}
									</p>
								)}
							</Show>
							<div class="platform-settings-scroll">
								<For each={all}>
									{(subreddit) => (
										<SettingRow
											label={<span class="text-sm">r/{subreddit}</span>}
											pending={settings.pending(HIDDEN) && last() === subreddit}
										>
											<Toggle
												size="sm"
												aria-label={`show r/${subreddit}`}
												checked={!hidden().has(subreddit)}
												onChange={() => {
													setLast(subreddit);
													settings.update(HIDDEN, (current) => toggled(current, subreddit));
												}}
											/>
										</SettingRow>
									)}
								</For>
							</div>
						</Show>
					</SettingsGroup>
				)}
			</AsyncState>
		</>
	);
}
