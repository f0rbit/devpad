import { SettingToggle, SettingsGroup } from "./setting-toggle";
import { type SettingsProps, use_connection_settings } from "./use-settings";

const DEFAULTS = { all_projects: true };

export default function DevpadSettings(props: SettingsProps) {
	const settings = use_connection_settings(props, DEFAULTS, "devpad-settings");

	return (
		<SettingsGroup title="what this account shows" note="Project-level filtering is coming soon.">
			<SettingToggle settings={settings} name="all_projects" label="include all projects" />
		</SettingsGroup>
	);
}
