import { format_month, format_short_date } from "@devpad/core/ui";
import { Timeline } from "@f0rbit/ui";
import { For, onMount, Show } from "solid-js";
import type { WeeklyActivity } from "@/utils/analytics";
import type { CommitGroup, TimelineItem } from "@/utils/types";
import { summary_item } from "../timeline-list";

type ActivityChartProps = {
	activity: WeeklyActivity[];
	onSelectDate?: (date: string) => void;
	selectedDate?: string | null;
	maxCount: number;
};

type ActivityPreviewProps = {
	date: string;
	/** The day's entry count from the stats endpoint. */
	count: number;
	/** The day's timeline entries; `null` while they load or when the read failed. */
	items: (TimelineItem | CommitGroup)[] | null;
	failed: boolean;
};

const PREVIEW_LIMIT = 10;

const formatDate = (dateStr: string): string => format_short_date(new Date(dateStr));

const formatFullDate = (dateStr: string): string => {
	const at = new Date(dateStr);
	return `${at.toLocaleDateString("en-GB", { weekday: "long" }).toLowerCase()}, ${format_short_date(at)}`;
};

const formatMonth = (dateStr: string): string => format_month(new Date(dateStr));

// Intensity level 0-4 relative to the busiest day.
const getIntensity = (count: number, max: number): number => {
	if (count === 0 || max === 0) return 0;
	const ratio = count / max;
	if (ratio <= 0.25) return 1;
	if (ratio <= 0.5) return 2;
	if (ratio <= 0.75) return 3;
	return 4;
};

const DAY_LABELS = ["mon", "", "wed", "", "fri", "", ""];

/** Each week's month label, shown only where the month changes (a year spans 12, the first duplicate is dropped). */
const month_labels = (activity: WeeklyActivity[]): string[] => {
	let last = "";
	const labels = activity.map((week) => {
		const first = week.days.at(0);
		if (!first) return "";
		const month = formatMonth(first.date);
		if (month === last) return "";
		last = month;
		return month;
	});
	const shown = labels.filter((label) => label !== "").length;
	if (shown <= 12) return labels;
	const first = labels.findIndex((label) => label !== "");
	return labels.map((label, index) => (index === first ? "" : label));
};

/**
 * The year heatmap is wider than a phone, so it scrolls inside its own box and
 * opens scrolled to the most recent week.
 */
export default function ActivityChart(props: ActivityChartProps) {
	let scroller: HTMLDivElement | undefined;
	onMount(() => {
		if (scroller) scroller.scrollLeft = scroller.scrollWidth;
	});
	const labels = () => month_labels(props.activity);

	return (
		<div class="activity-scroll" ref={scroller}>
			<div class="activity-grid">
				<div class="activity-week activity-day-labels" aria-hidden="true">
					<span class="activity-month-label" />
					<For each={DAY_LABELS}>{(label) => <span class="activity-day-label">{label}</span>}</For>
				</div>
				<For each={props.activity}>
					{(week, index) => (
						<div class="activity-week">
							<span class="activity-month-label">{labels()[index()]}</span>
							<For each={week.days}>
								{(day) => (
									<button
										type="button"
										class="activity-cell"
										data-level={getIntensity(day.count, props.maxCount)}
										data-selected={props.selectedDate === day.date ? "true" : undefined}
										title={`${formatDate(day.date)}: ${String(day.count)} entries`}
										aria-label={`${formatDate(day.date)}: ${String(day.count)} entries`}
										onClick={() => props.onSelectDate?.(day.date)}
									/>
								)}
							</For>
						</div>
					)}
				</For>
			</div>
		</div>
	);
}

export function ActivityPreview(props: ActivityPreviewProps) {
	return (
		<div class="activity-preview">
			<div class="row row-between">
				<span class="font-medium text-sm">{formatFullDate(props.date)}</span>
				<span class="text-faint text-xs">
					{props.count} {props.count === 1 ? "entry" : "entries"}
				</span>
			</div>
			<Show when={props.count > 0} fallback={<p class="text-faint text-sm">No activity on this day.</p>}>
				<Show when={!props.failed} fallback={<p class="text-faint text-sm">Couldn't load this day's entries.</p>}>
					<Show when={props.items} fallback={<p class="text-faint text-sm">loading…</p>}>
						{(items) => (
							<>
								<Timeline items={items().slice(0, PREVIEW_LIMIT).map(summary_item)} />
								<Show when={items().length > PREVIEW_LIMIT}>
									<p class="text-faint text-sm">and {items().length - PREVIEW_LIMIT} more…</p>
								</Show>
							</>
						)}
					</Show>
				</Show>
			</Show>
		</div>
	);
}
