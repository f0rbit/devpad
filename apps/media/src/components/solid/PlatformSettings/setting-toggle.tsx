import { SettingRow } from "@devpad/core/ui";
import { Toggle } from "@f0rbit/ui";
import { type JSX, Show } from "solid-js";
import type { ConnectionSettings } from "./use-settings";

type SettingToggleProps = {
	settings: ConnectionSettings;
	name: string;
	label: string;
	description?: JSX.Element;
};

/** One boolean connection setting as an optimistic SettingRow: pending spinner, per-row revert error. */
export function SettingToggle(props: SettingToggleProps) {
	const pending = () => props.settings.pending(props.name);
	return (
		<SettingRow
			label={<span class="text-sm">{props.label}</span>}
			description={props.description}
			pending={pending()}
			error={
				<Show when={props.settings.error(props.name)}>{(message) => <>couldn't save, reverted · {message()}</>}</Show>
			}
		>
			<Toggle
				size="sm"
				aria-label={props.label}
				checked={props.settings.flag(props.name)}
				disabled={pending()}
				onChange={() => {
					props.settings.update(props.name, (current) => current !== true);
				}}
			/>
		</SettingRow>
	);
}

/** A titled block of setting rows inside a platform card. */
export function SettingsGroup(props: { title: string; note?: string; children: JSX.Element }) {
	return (
		<div class="platform-settings-group">
			<h3 class="platform-settings-title">{props.title}</h3>
			<div class="platform-settings-rows">{props.children}</div>
			<Show when={props.note}>
				<p class="text-faint text-xs">{props.note}</p>
			</Show>
		</div>
	);
}
