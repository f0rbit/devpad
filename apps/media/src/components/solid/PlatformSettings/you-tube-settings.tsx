import { Show } from "solid-js";
import { SettingToggle, SettingsGroup } from "./setting-toggle";
import { type SettingsProps, use_connection_settings } from "./use-settings";

const DEFAULTS = { include_watch_history: true, include_liked: false };

const channel_of = (settings: Record<string, unknown> | null): string | null => {
	const name = settings?.channel_name;
	return typeof name === "string" && name !== "" ? name : null;
};

export default function YouTubeSettings(props: SettingsProps) {
	const settings = use_connection_settings(props, DEFAULTS, "you-tube-settings");

	return (
		<SettingsGroup title="what this channel shows">
			<Show when={channel_of(props.settings)}>{(name) => <p class="text-faint text-sm">channel: {name()}</p>}</Show>
			<SettingToggle settings={settings} name="include_watch_history" label="include watch history" />
			<SettingToggle settings={settings} name="include_liked" label="include liked videos" />
		</SettingsGroup>
	);
}
