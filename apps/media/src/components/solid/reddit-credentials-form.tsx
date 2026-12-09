import { ErrorDisplay } from "@devpad/core/ui";
import { Button, FormField, Input } from "@f0rbit/ui";
import { createSignal, Show } from "solid-js";
import { run_task } from "@/lib/run-task";
import { getClient } from "@/utils/client";

type RedditCredentialsFormProps = {
	profileId: string;
	onSuccess: () => void;
	existingClientId?: string | null;
};

export default function RedditCredentialsForm(props: RedditCredentialsFormProps) {
	const [redditUsername, setRedditUsername] = createSignal("");
	const [clientId, setClientId] = createSignal(props.existingClientId ?? "");
	const [clientSecret, setClientSecret] = createSignal("");
	const [error, setError] = createSignal<string | null>(null);
	const [submitting, setSubmitting] = createSignal(false);
	const [showHelp, setShowHelp] = createSignal(false);

	const handleSubmit = async (e: Event) => {
		e.preventDefault();
		setError(null);

		if (!redditUsername().trim()) {
			setError("Reddit username is required");
			return;
		}

		if (!clientId().trim() || !clientSecret().trim()) {
			setError("Both Client ID and Client Secret are required");
			return;
		}

		setSubmitting(true);

		const result = await getClient().media.credentials.save("reddit", {
			profile_id: props.profileId,
			reddit_username: redditUsername().trim(),
			client_id: clientId().trim(),
			client_secret: clientSecret().trim(),
		});

		if (result.ok) {
			props.onSuccess();
		} else {
			setError(result.error.message);
		}

		setSubmitting(false);
	};

	return (
		<div>
			<p class="text-subtle text-sm">Reddit requires you to create your own app for API access.</p>
			<button type="button" class="media-link-button text-sm" onClick={() => setShowHelp(!showHelp())}>
				{showHelp() ? "hide instructions" : "how to get credentials"}
			</button>

			<Show when={showHelp()}>
				<ol class="media-steps text-sm text-subtle">
					<li>
						Go to{" "}
						<a href="https://www.reddit.com/prefs/apps" target="_blank" rel="noopener noreferrer">
							reddit.com/prefs/apps
						</a>
					</li>
					<li>Click "create another app..." at the bottom</li>
					<li>Choose "script" as the app type</li>
					<li>
						For redirect URI, enter: <code class="text-xs">http://localhost</code>
					</li>
					<li>Copy the Client ID (under your app name) and Secret</li>
				</ol>
			</Show>

			<form
				onSubmit={(e) => {
					run_task(handleSubmit(e), { component: "reddit-credentials-form", action: "submit" });
				}}
				class="stack media-form"
			>
				<FormField label="your Reddit username" id="reddit-username">
					<Input
						id="reddit-username"
						value={redditUsername()}
						onInput={(e) => setRedditUsername(e.currentTarget.value)}
						placeholder="e.g., spez"
						disabled={submitting()}
					/>
				</FormField>

				<FormField label="client id" id="client-id">
					<Input
						id="client-id"
						value={clientId()}
						onInput={(e) => setClientId(e.currentTarget.value)}
						placeholder="e.g., AbCdEfGhIjKlMn"
						disabled={submitting()}
					/>
				</FormField>

				<FormField label="client secret" id="client-secret">
					<Input
						id="client-secret"
						type="password"
						value={clientSecret()}
						onInput={(e) => setClientSecret(e.currentTarget.value)}
						placeholder="enter your client secret"
						disabled={submitting()}
					/>
				</FormField>

				<Show when={error()}>{(message) => <ErrorDisplay class="text-sm" message={message()} />}</Show>

				<div class="row row-end">
					<Button variant="secondary" type="submit" loading={submitting()}>
						connect Reddit
					</Button>
				</div>
			</form>
		</div>
	);
}
