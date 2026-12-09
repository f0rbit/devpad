import { Spinner } from "@f0rbit/ui";
import { children, type JSX, Show } from "solid-js";

export type SettingRowProps = {
	label: JSX.Element;
	description?: JSX.Element;
	/** The control: Toggle, Checkbox, Select, Button… */
	children?: JSX.Element;
	/** Shows a small spinner beside the label while a write is in flight. */
	pending?: boolean;
	/** Per-row error, e.g. `use_optimistic`'s `error(key)` formatted for display. */
	error?: JSX.Element;
	class?: string;
	"data-testid"?: string;
};

/** One labelled setting: label + description on the left, control on the right, error beneath. */
export function SettingRow(props: SettingRowProps) {
	// Each slot is resolved once: reading a JSX prop in both `<Show when>` and the
	// body would create its elements twice and break SSR hydration keys.
	const description = children(() => props.description);
	const control = children(() => props.children);
	const error = children(() => props.error);
	return (
		<div
			class={["setting-row", props.class ?? ""].filter(Boolean).join(" ")}
			data-pending={props.pending ? "true" : undefined}
			data-testid={props["data-testid"]}
		>
			<div class="setting-row-text">
				<div class="row row-sm">
					{props.label}
					<Show when={props.pending}>
						<Spinner size="sm" aria-label="saving" />
					</Show>
				</div>
				<Show when={description()}>
					<div class="text-sm text-subtle">{description()}</div>
				</Show>
			</div>
			<Show when={control()}>
				<div class="setting-row-control">{control()}</div>
			</Show>
			<Show when={error()}>
				<div class="setting-row-error text-xs" role="alert">
					{error()}
				</div>
			</Show>
		</div>
	);
}
