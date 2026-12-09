import { Button, Card, Status } from "@f0rbit/ui";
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

/** `setup` = never connected; `inactive` = connected but paused; `active` = syncing. */
type CardState = "setup" | "inactive" | "active";

const STATUS_STATE = { setup: "inactive", inactive: "inactive", active: "active" } as const satisfies Record<
	CardState,
	"active" | "inactive"
>;

const STATUS_LABEL = { setup: "not connected", inactive: "paused", active: "active" } as const satisfies Record<
	CardState,
	string
>;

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
	return (
		<div class="platform-card-setup">
			<RedditCredentialsForm profileId={props.profileId} onSuccess={props.onConnectionChange} existingClientId={null} />
		</div>
	);
}

function TwitterOAuthButton(props: { profileId: string; apiOrigin: string }) {
	const handleConnect = () => {
		// OAuth routes now accept cookie-based auth, just need profile_id
		window.location.href = apiUrls.connect("twitter", props.profileId, props.apiOrigin);
	};

	return (
		<div
			class="platform-card-setup platform-card-oauth"
			data-connect-url={apiUrls.connect("twitter", props.profileId, props.apiOrigin)}
		>
			<p class="text-subtle text-sm">Connect your Twitter/X account to sync your tweets.</p>
			<div class="row row-end">
				<Button variant="secondary" onClick={handleConnect}>
					connect Twitter/X
				</Button>
			</div>
		</div>
	);
}

function GitHubOAuthButton(props: { profileId: string; apiOrigin: string }) {
	const handleConnect = () => {
		// OAuth routes now accept cookie-based auth, just need profile_id
		window.location.href = apiUrls.connect("github", props.profileId, props.apiOrigin);
	};

	return (
		<div
			class="platform-card-setup platform-card-oauth"
			data-connect-url={apiUrls.connect("github", props.profileId, props.apiOrigin)}
		>
			<p class="text-subtle text-sm">Connect your GitHub account to sync your commits and pull requests.</p>
			<div class="row row-end">
				<Button variant="secondary" onClick={handleConnect}>
					connect GitHub
				</Button>
			</div>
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
	const account = () => props.connection.account_id;
	const settings = () => props.connection.settings ?? null;

	return (
		<Switch>
			<Match when={props.platform === "github"}>
				<GitHubSettings profileId={props.profileId} profileSlug={props.profileSlug} />
			</Match>
			<Match when={props.platform === "bluesky"}>
				<BlueskySettings accountId={account()} settings={settings()} onUpdate={props.onUpdate} />
			</Match>
			<Match when={props.platform === "youtube"}>
				<YouTubeSettings accountId={account()} settings={settings()} onUpdate={props.onUpdate} />
			</Match>
			<Match when={props.platform === "devpad"}>
				<DevpadSettings accountId={account()} settings={settings()} onUpdate={props.onUpdate} />
			</Match>
			<Match when={props.platform === "reddit"}>
				<RedditSettings accountId={account()} settings={settings()} onUpdate={props.onUpdate} />
			</Match>
			<Match when={props.platform === "twitter"}>
				<TwitterSettings accountId={account()} settings={settings()} onUpdate={props.onUpdate} />
			</Match>
		</Switch>
	);
}

export default function PlatformCard(props: Props) {
	const state = (): CardState => {
		if (!props.connection) return "setup";
		return props.connection.is_active ? "active" : "inactive";
	};

	const meta = (connection: ConnectionWithSettings): string => {
		const parts = [connection.platform_username ?? "connected"];
		if (state() === "inactive") parts.push("paused");
		if (state() === "active" && connection.last_fetched_at)
			parts.push(`synced ${format.relative(connection.last_fetched_at)}`);
		return parts.join(" · ");
	};

	return (
		<Card class={`platform-card platform-${props.platform}`} data-state={state()} data-platform={props.platform}>
			<div class="platform-card-head">
				<span class="platform-card-icon">
					<PlatformIcon platform={props.platform} size={18} />
				</span>
				<div class="platform-card-title">
					<h3 class="platform-card-name">{format.platform(props.platform)}</h3>
					<Show when={props.connection} keyed>
						{(connection) => <span class="platform-card-meta">{meta(connection)}</span>}
					</Show>
				</div>
				<div class="row row-sm platform-card-actions">
					<Status state={STATUS_STATE[state()]} label={STATUS_LABEL[state()]} />
					<Show when={props.connection} keyed>
						{(connection) => (
							<ConnectionActions
								accountId={connection.account_id}
								isActive={connection.is_active ?? false}
								state={state() === "active" ? "active" : "inactive"}
								onAction={props.onConnectionChange}
							/>
						)}
					</Show>
				</div>
			</div>

			<Switch>
				<Match when={state() === "setup" && props.platform === "reddit"}>
					<RedditSetup profileId={props.profileId} onConnectionChange={props.onConnectionChange} />
				</Match>
				<Match when={state() === "setup" && props.platform === "twitter"}>
					<TwitterOAuthButton profileId={props.profileId} apiOrigin={props.apiOrigin ?? ""} />
				</Match>
				<Match when={state() === "setup" && props.platform === "github"}>
					<GitHubOAuthButton profileId={props.profileId} apiOrigin={props.apiOrigin ?? ""} />
				</Match>
				<Match when={state() === "setup"}>
					<PlatformSetupForm
						platform={props.platform}
						profileId={props.profileId}
						onSuccess={props.onConnectionChange}
					/>
				</Match>
				<Match when={state() === "active" && props.connection} keyed>
					{(connection) => (
						<div class="platform-card-body">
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
		</Card>
	);
}
