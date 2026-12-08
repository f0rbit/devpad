import { Button, Status } from "@f0rbit/ui";
import { Match, Show, Switch } from "solid-js";
import { apiUrls } from "@/utils/client";
import { format } from "@/utils/formatters";
import type { ConnectionWithSettings } from "@/utils/types";
import ConnectionActions from "./connection-actions";
import PlatformIcon from "./platform-icon";
import BlueskySettings from "./PlatformSettings/bluesky-settings";
import DevpadSettings from "./PlatformSettings/devpad-settings";
import GitHubSettings from "./PlatformSettings/git-hub-settings";
import RedditSettings from "./PlatformSettings/reddit-settings";
import TwitterSettings from "./PlatformSettings/twitter-settings";
import YouTubeSettings from "./PlatformSettings/you-tube-settings";
import PlatformSetupForm, { type Platform } from "./platform-setup-form";
import RedditCredentialsForm from "./reddit-credentials-form";

type ConnectionState = "not_configured" | "inactive" | "active" | "error";
const mapState = (s: ConnectionState): "active" | "inactive" | "error" => (s === "not_configured" ? "inactive" : s);

type Props = {
	platform: Platform;
	profileId: string;
	profileSlug: string;
	/** Server-known devpad API origin (see `serverApiOrigin`); falls back to the client's API host when empty. */
	apiOrigin?: string;
	connection: ConnectionWithSettings | null;
	onConnectionChange: () => void;
};

function RedditSetup(props: { profileId: string; onConnectionChange: () => void }) {
	// Reddit "script" apps authenticate directly when saving credentials,
	// so saving credentials = connecting (no OAuth redirect needed)

	const handleCredentialsSaved = () => {
		// Credentials saved + authenticated = connection created
		// Refresh the connections list to show the new connection
		props.onConnectionChange();
	};

	return (
		<div class="oauth-setup">
			<RedditCredentialsForm profileId={props.profileId} onSuccess={handleCredentialsSaved} existingClientId={null} />
		</div>
	);
}

function TwitterOAuthButton(props: { profileId: string; apiOrigin: string }) {
	const handleConnect = () => {
		// OAuth routes now accept cookie-based auth, just need profile_id
		window.location.href = apiUrls.connect("twitter", props.profileId, props.apiOrigin);
	};

	return (
		<div class="oauth-setup" data-connect-url={apiUrls.connect("twitter", props.profileId, props.apiOrigin)}>
			<p class="text-faint text-sm">Connect your Twitter/X account to sync your tweets.</p>
			<Button variant="secondary" onClick={handleConnect}>
				Connect with Twitter/X
			</Button>
		</div>
	);
}

function GitHubOAuthButton(props: { profileId: string; apiOrigin: string }) {
	const handleConnect = () => {
		// OAuth routes now accept cookie-based auth, just need profile_id
		window.location.href = apiUrls.connect("github", props.profileId, props.apiOrigin);
	};

	return (
		<div class="oauth-setup" data-connect-url={apiUrls.connect("github", props.profileId, props.apiOrigin)}>
			<p class="text-faint text-sm">Connect your GitHub account to sync your commits and pull requests.</p>
			<Button variant="secondary" onClick={handleConnect}>
				Connect with GitHub
			</Button>
		</div>
	);
}

type ActiveConnectionSettingsProps = {
	platform: Platform;
	profileId: string;
	profileSlug: string;
	connection: ConnectionWithSettings;
	onUpdate: () => void;
};

function ActiveConnectionSettings(props: ActiveConnectionSettingsProps) {
	return (
		<Switch>
			<Match when={props.platform === "github"}>
				<GitHubSettings profileId={props.profileId} profileSlug={props.profileSlug} />
			</Match>
			<Match when={props.platform === "bluesky"}>
				<BlueskySettings
					accountId={props.connection.account_id}
					settings={props.connection.settings as { include_replies?: boolean; include_reposts?: boolean } | null}
					onUpdate={props.onUpdate}
				/>
			</Match>
			<Match when={props.platform === "youtube"}>
				<YouTubeSettings
					accountId={props.connection.account_id}
					settings={
						props.connection.settings as {
							include_watch_history?: boolean;
							include_liked?: boolean;
							channel_name?: string;
						} | null
					}
					onUpdate={props.onUpdate}
				/>
			</Match>
			<Match when={props.platform === "devpad"}>
				<DevpadSettings
					accountId={props.connection.account_id}
					settings={props.connection.settings as { hidden_projects?: string[]; all_projects?: boolean } | null}
					onUpdate={props.onUpdate}
				/>
			</Match>
			<Match when={props.platform === "reddit"}>
				<RedditSettings
					accountId={props.connection.account_id}
					settings={
						props.connection.settings as {
							include_posts?: boolean;
							include_comments?: boolean;
							hidden_subreddits?: string[];
						} | null
					}
					onUpdate={props.onUpdate}
				/>
			</Match>
			<Match when={props.platform === "twitter"}>
				<TwitterSettings
					accountId={props.connection.account_id}
					settings={
						props.connection.settings as {
							include_retweets?: boolean;
							include_replies?: boolean;
							hide_sensitive?: boolean;
						} | null
					}
					onUpdate={props.onUpdate}
				/>
			</Match>
		</Switch>
	);
}

export default function PlatformCard(props: Props) {
	const state = (): ConnectionState => {
		if (!props.connection) return "not_configured";
		return props.connection.is_active ? "active" : "inactive";
	};

	const cardClass = () => {
		const base = `card platform-card platform-${props.platform}`;
		if (state() === "inactive") return `${base} card-inactive`;
		if (state() === "not_configured") return `${base} card-setup`;
		return base;
	};

	return (
		<div class={cardClass()}>
			<div class="row row-between" style={{ gap: "4px" }}>
				<div class="row" style={{ gap: "12px" }}>
					<PlatformIcon platform={props.platform} size={24} />
					<div class="row row-sm" style={{ "margin-bottom": state() === "inactive" ? "-0.15rem" : "" }}>
						<h6 class="text-muted font-medium">{format.platform(props.platform)}</h6>
						<Show when={props.connection} keyed>
							{(connection) => (
								<>
									<span class="text-subtle text-sm">{"·"}</span>
									<span class="text-subtle text-sm">
										{connection.platform_username ?? "Connected"}
										<Show when={state() === "inactive"}> · Paused</Show>
										<Show when={state() === "active" && connection.last_fetched_at} keyed>
											{(lastFetched) => <> · Last synced: {format.relative(lastFetched)}</>}
										</Show>
									</span>
								</>
							)}
						</Show>
					</div>
				</div>
				<div class="row items-center">
					<Status state={mapState(state())} />
					<Show when={props.connection} keyed>
						{(connection) => (
							<ConnectionActions
								accountId={connection.account_id}
								isActive={connection.is_active ?? false}
								state={state() as "active" | "inactive"}
								onAction={props.onConnectionChange}
							/>
						)}
					</Show>
				</div>
			</div>

			<Switch>
				<Match when={state() === "not_configured" && props.platform === "reddit"}>
					<RedditSetup profileId={props.profileId} onConnectionChange={props.onConnectionChange} />
				</Match>
				<Match when={state() === "not_configured" && props.platform === "twitter"}>
					<TwitterOAuthButton profileId={props.profileId} apiOrigin={props.apiOrigin ?? ""} />
				</Match>
				<Match when={state() === "not_configured" && props.platform === "github"}>
					<GitHubOAuthButton profileId={props.profileId} apiOrigin={props.apiOrigin ?? ""} />
				</Match>
				<Match when={state() === "not_configured"}>
					<PlatformSetupForm
						platform={props.platform}
						profileId={props.profileId}
						onSuccess={props.onConnectionChange}
					/>
				</Match>
				<Match when={state() === "active" && props.connection} keyed>
					{(connection) => (
						<div class="platform-settings">
							<ActiveConnectionSettings
								platform={props.platform}
								profileId={props.profileId}
								profileSlug={props.profileSlug}
								connection={connection}
								onUpdate={props.onConnectionChange}
							/>
						</div>
					)}
				</Match>
			</Switch>
		</div>
	);
}
