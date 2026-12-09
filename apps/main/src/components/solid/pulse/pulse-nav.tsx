import { SegmentedControl } from "@f0rbit/ui";
import { Show } from "solid-js";
import { PULSE_RANGES, PULSE_TABS, type PulseRange, type PulseTab, pulse_href } from "./pulse-model";

type PulseNavProps = {
	projectSlug: string;
	tab: PulseTab;
	range: PulseRange;
	/** Shown as a count on the errors tab; omitted when zero or unknown. */
	errorCount?: number;
};

/** Tabs + time window as link SegmentedControls. Server-rendered only: every item is a plain link. */
export default function PulseNav(props: PulseNavProps) {
	const tabs = () =>
		PULSE_TABS.map((name) => ({
			value: name,
			label: (
				<span data-tab={name} data-testid={`pulse-tab-${name}`}>
					{name}
				</span>
			),
			count: name === "errors" && props.errorCount ? props.errorCount : undefined,
			href: pulse_href(props.projectSlug, name, props.range),
		}));
	const ranges = () => PULSE_RANGES.map((value) => ({ value, href: pulse_href(props.projectSlug, props.tab, value) }));

	return (
		<div class="pulse-toolbar">
			<SegmentedControl label="pulse tabs" data-testid="pulse-tabs" items={tabs()} value={props.tab} />
			<Show when={props.tab !== "subscriptions"}>
				<SegmentedControl label="time window" size="sm" items={ranges()} value={props.range} />
			</Show>
		</div>
	);
}
