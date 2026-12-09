import { SettingRow } from "@devpad/core/ui";
import { Toggle } from "@f0rbit/ui";
import { SettingToggle, SettingsGroup } from "./setting-toggle";
import { type SettingsProps, use_connection_settings } from "./use-settings";

const DEFAULTS = { include_replies: true, include_reposts: false };

export default function BlueskySettings(props: SettingsProps) {
	const settings = use_connection_settings(props, DEFAULTS, "bluesky-settings");

	return (
		<SettingsGroup title="what this account shows">
			<SettingRow label={<span class="text-sm">include my posts</span>} description="Always on.">
				<Toggle size="sm" aria-label="include my posts" checked disabled />
			</SettingRow>
			<SettingToggle settings={settings} name="include_replies" label="include replies" />
			<SettingToggle settings={settings} name="include_reposts" label="include reposts" />
		</SettingsGroup>
	);
}
