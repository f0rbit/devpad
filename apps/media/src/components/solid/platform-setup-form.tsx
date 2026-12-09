import { ErrorDisplay } from "@devpad/core/ui";
import { Button, FormField, Input } from "@f0rbit/ui";
import { createSignal, Show } from "solid-js";
import { run_task } from "@/lib/run-task";
import { getClient } from "@/utils/client";
import { format } from "@/utils/formatters";

export type Platform = "github" | "bluesky" | "youtube" | "devpad" | "reddit" | "twitter";

type PlatformConfig = {
	tokenLabel: string;
	tokenPlaceholder: string;
	usernameLabel: string;
	usernamePlaceholder: string;
	helpText: string;
};

type Props = {
	platform: Platform;
	profileId: string;
	onSuccess: () => void;
};

type ManualSetupPlatform = "bluesky" | "youtube" | "devpad";

const PLATFORM_CONFIG: Record<ManualSetupPlatform, PlatformConfig> = {
	bluesky: {
		tokenLabel: "app password",
		tokenPlaceholder: "xxxx-xxxx-xxxx-xxxx",
		usernameLabel: "handle",
		usernamePlaceholder: "user.bsky.social",
		helpText: "Create an app password in Settings > App Passwords",
	},
	youtube: {
		tokenLabel: "API key",
		tokenPlaceholder: "AIzaSy...",
		usernameLabel: "channel id",
		usernamePlaceholder: "UC...",
		helpText: "Get an API key from console.developers.google.com",
	},
	devpad: {
		tokenLabel: "API token",
		tokenPlaceholder: "dp_...",
		usernameLabel: "username",
		usernamePlaceholder: "your-username",
		helpText: "Generate a token in your devpad settings",
	},
};

export default function PlatformSetupForm(props: Props) {
	const config = () => PLATFORM_CONFIG[props.platform as ManualSetupPlatform];

	const [token, setToken] = createSignal("");
	const [username, setUsername] = createSignal("");
	const [submitting, setSubmitting] = createSignal(false);
	const [error, setError] = createSignal<string | null>(null);

	const handleSubmit = async (e: Event) => {
		e.preventDefault();
		setSubmitting(true);
		setError(null);

		const result = await getClient().media.connections.create({
			platform: props.platform,
			access_token: token(),
			platform_username: username() || undefined,
			profile_id: props.profileId,
		});

		if (!result.ok) {
			setError(result.error.message);
			setSubmitting(false);
			return;
		}

		setSubmitting(false);
		props.onSuccess();
	};

	return (
		<form
			onSubmit={(e) => {
				run_task(handleSubmit(e), { component: "platform-setup-form", action: "submit" });
			}}
			class="platform-card-setup stack"
		>
			<FormField label={config().tokenLabel} id="platform-token" required>
				<Input
					id="platform-token"
					type="password"
					value={token()}
					onInput={(e) => setToken(e.currentTarget.value)}
					placeholder={config().tokenPlaceholder}
				/>
			</FormField>
			<FormField label={`${config().usernameLabel} (optional)`} id="platform-username" description={config().helpText}>
				<Input
					id="platform-username"
					value={username()}
					onInput={(e) => setUsername(e.currentTarget.value)}
					placeholder={config().usernamePlaceholder}
				/>
			</FormField>
			<Show when={error()}>{(message) => <ErrorDisplay class="text-sm" message={message()} />}</Show>
			<div class="row row-end">
				<Button variant="secondary" type="submit" loading={submitting()} disabled={submitting() || !token()}>
					{`connect ${format.platform(props.platform)}`}
				</Button>
			</div>
		</form>
	);
}
