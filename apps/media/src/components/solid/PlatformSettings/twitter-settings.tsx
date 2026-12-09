import { SettingToggle, SettingsGroup } from "./setting-toggle";
import { type SettingsProps, use_connection_settings } from "./use-settings";

const DEFAULTS = { include_retweets: true, include_replies: false, hide_sensitive: false };

export default function TwitterSettings(props: SettingsProps) {
	const settings = use_connection_settings(props, DEFAULTS, "twitter-settings");

	return (
		<SettingsGroup title="what this account shows" note="Changes apply on the next sync.">
			<SettingToggle settings={settings} name="include_retweets" label="include retweets" />
			<SettingToggle settings={settings} name="include_replies" label="include replies" />
			<SettingToggle settings={settings} name="hide_sensitive" label="hide sensitive content" />
		</SettingsGroup>
	);
}
