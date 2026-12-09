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

/** The visible tab label. `subscriptions` keeps its URL value and testid but reads "alerts", like its heading. */
const TAB_LABEL: Record<PulseTab, string> = {
	overview: "overview",
	errors: "errors",
	logs: "logs",
	requests: "requests",
	subscriptions: "alerts",
};

/** Tabs + time window as link SegmentedControls. Server-rendered only: every item is a plain link. */
export default function PulseNav(props: PulseNavProps) {
	const tabs = () =>
		PULSE_TABS.map((name) => ({
			value: name,
			label: (
				<span data-tab={name} data-testid={`pulse-tab-${name}`}>
					{TAB_LABEL[name]}
				</span>
			),
			count: name === "errors" && props.errorCount ? props.errorCount : undefined,
			href: pulse_href(props.projectSlug, name, props.range),
		}));
	const ranges = () => PULSE_RANGES.map((value) => ({ value, href: pulse_href(props.projectSlug, props.tab, value) }));

	return (
		<div class="pulse-toolbar">
			<div class="pulse-tabs-scroll">
				<SegmentedControl label="pulse tabs" data-testid="pulse-tabs" items={tabs()} value={props.tab} />
			</div>
			<Show when={props.tab !== "subscriptions"}>
				<SegmentedControl label="time window" size="sm" items={ranges()} value={props.range} />
			</Show>
		</div>
	);
}
