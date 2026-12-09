/**
 * @module solid/pipelines/StageEventTimeline
 *
 * Stage-event timeline for the run-detail page, on the library Timeline.
 *
 * Seeded from the page's server-side events read (`initial`); it fetches
 * `client.pipelines.events.list(run_id)` itself only when that read failed. Each event is
 * a timeline item: a ring in the kind's core tone (`STAGE_EVENT`, the one
 * status vocabulary), the kind label + stage as the
 * title, a relative time as `meta` (absolute ISO in the `title` attr) and
 * the payload as an expandable CodeBlock.
 */

import { stage_event_spec, TIMELINE_TONE } from "@devpad/core/ui";
import { getBrowserClient } from "@devpad/core/ui/client";
import type { PipelineStageEvent } from "@devpad/schema";
import { try_catch } from "@f0rbit/corpus";
import { Banner, CodeBlock, Empty, Skeleton, Timeline, type TimelineItem } from "@f0rbit/ui";
import { createMemo, createSignal, onMount, Show } from "solid-js";
import { run_task } from "@/lib/run-task";
import IslandBoundary from "@/components/solid/pipelines/island-boundary";

type StageEventTimelineProps = {
	run_id: string;
	/** The page's server-side events read; `null` when that read failed. */
	initial?: PipelineStageEvent[] | null;
};

/**
 * Format an ISO timestamp as a relative string. Bucket boundaries are
 * deliberately coarse — seconds for very recent, then minutes, hours,
 * days. Anything older than ~30 days falls back to the absolute date.
 */
const format_relative = (iso: string): string => {
	const then = new Date(iso).getTime();
	if (Number.isNaN(then)) return iso;
	const now = Date.now();
	const diff_ms = Math.max(0, now - then);
	const seconds = Math.floor(diff_ms / 1000);
	if (seconds < 5) return "just now";
	if (seconds < 60) return `${String(seconds)}s ago`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${String(minutes)}m ago`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${String(hours)}h ago`;
	const days = Math.floor(hours / 24);
	if (days < 30) return `${String(days)}d ago`;
	return new Date(iso).toLocaleDateString();
};

const stringify_payload = (payload: unknown): string => {
	if (payload === null || payload === undefined) return "null";
	const serialized = try_catch(
		() => JSON.stringify(payload, null, 2),
		(e: unknown) => e,
	);
	return serialized.ok ? serialized.value : "[unserializable payload]";
};

const to_item = (ev: PipelineStageEvent): TimelineItem => {
	const spec = stage_event_spec(ev.kind, ev.payload);
	return {
		id: ev.id,
		tone: TIMELINE_TONE[spec.tone],
		title: `${spec.label} · ${ev.stage_name}`,
		meta: <time title={ev.ts}>{format_relative(ev.ts)}</time>,
		children: <CodeBlock language="json" code={stringify_payload(ev.payload)} />,
	};
};

export default function StageEventTimeline(props: StageEventTimelineProps) {
	return (
		<IslandBoundary component="StageEventTimeline" run_id={props.run_id}>
			<StageEventTimelineContent {...props} />
		</IslandBoundary>
	);
}

const StageEventTimelineContent = (props: StageEventTimelineProps) => {
	// Seeded from the page's server read, so the timeline renders populated with no skeleton.
	// Only a failed server read (`initial` null) makes the island fetch for itself.
	const seeded = props.initial ?? null;
	const [events, setEvents] = createSignal<PipelineStageEvent[]>(seeded ?? []);
	const [loading, setLoading] = createSignal<boolean>(seeded === null);
	const [error, setError] = createSignal<string | null>(null);
	// Timeline reads `items` more than once; a memo builds each item's JSX once per change.
	const items = createMemo(() => events().map(to_item));

	const load = async () => {
		const client = getBrowserClient();
		const result = await client.pipelines.events.list(props.run_id);
		if (!result.ok) {
			setError(result.error.message);
			setLoading(false);
			return;
		}
		setEvents(result.value);
		setLoading(false);
	};

	onMount(() => {
		if (seeded !== null) return;
		run_task(load(), { component: "stage-event-timeline", action: "load" });
	});

	return (
		<div class="stack stack-sm" data-testid="stage-event-timeline">
			<Show when={error()}>
				<Banner tone="error" size="compact">
					{error()}
				</Banner>
			</Show>

			<Show when={loading()}>
				<Skeleton rows={2} label="loading events" />
			</Show>

			<Show when={!loading() && events().length === 0 && error() === null}>
				<Empty size="sm" title="no events yet" description="Deploy, gate and CI events for this run appear here." />
			</Show>

			<Show when={events().length > 0}>
				<Timeline items={items()} />
			</Show>
		</div>
	);
};
