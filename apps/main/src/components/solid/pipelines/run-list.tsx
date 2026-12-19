/**
 * The pipeline tab's run list: ListRows led by a StatusBadge. Server-rendered
 * only (no `client:*` directive) — every interaction is a link. Tone and label
 * come from core's `RUN_STATUS`; the one actionable state (awaiting approval)
 * gets the page's primary "review" link, everything else stays quiet.
 */
import { StatusBadge } from "@devpad/core/ui";
import type { PipelineRun, RunStatus } from "@devpad/schema";
import { Empty, ListRow, Section } from "@f0rbit/ui";
import ChevronRight from "lucide-solid/icons/chevron-right";
import { For, Show } from "solid-js";
import { run_stage_line } from "@/utils/pipeline-plan";
import { short_sha } from "@/utils/pipeline-external";
import { format_duration, formatRelativeTime } from "@/utils/time-utils";

const ACTIONABLE: Record<RunStatus, boolean> = {
	queued: false,
	deploying: false,
	unconfirmed: false,
	baking: false,
	awaiting_approval: true,
	rolling_back: false,
	completed: false,
	rolled_back: false,
	failed: false,
	cancelled: false,
	superseded: false,
};

const target_of = (run: PipelineRun): string | null => {
	if (run.commit_sha) return short_sha(run.commit_sha);
	return run.version_set_id;
};

const time_of = (at: string | null): number | null => {
	if (!at) return null;
	const ms = new Date(at).getTime();
	return Number.isNaN(ms) ? null : ms;
};

const age_of = (run: PipelineRun): string | null => {
	const at = time_of(run.finished_at ?? run.started_at);
	return at === null ? null : formatRelativeTime(new Date(at));
};

/** In flight: where it's going and since when (a gate wait names the gate's TARGET stage). Finished: how long it took. */
const detail_of = (run: PipelineRun): string[] => {
	const started = time_of(run.started_at);
	const finished = time_of(run.finished_at);
	if (finished !== null && started !== null) return [`took ${format_duration(finished - started)}`, run.shape];
	if (finished !== null) return [run.shape];
	const stage = run_stage_line(run) ?? "queued";
	return started === null ? [stage] : [stage, `started ${formatRelativeTime(new Date(started))}`];
};

const RunRow = (props: { run: PipelineRun; href: string }) => {
	const target = () => target_of(props.run);
	return (
		<ListRow
			href={props.href}
			data-testid="pipeline-run-row"
			data-run-id={props.run.id}
			data-status={props.run.status}
			leading={<StatusBadge kind="run" value={props.run.status} />}
			title={
				<>
					{props.run.kind}
					<Show when={target()}>
						{(t) => (
							<>
								{" "}
								<span class="text-faint font-mono">{t()}</span>
							</>
						)}
					</Show>
				</>
			}
			subtitle={detail_of(props.run).join(" · ")}
			trailing={
				<Show
					when={ACTIONABLE[props.run.status]}
					fallback={
						<span class="row row-sm text-xs text-faint">
							<Show when={age_of(props.run)}>{(age) => <span>{age()}</span>}</Show>
							<ChevronRight size={14} aria-hidden />
						</span>
					}
				>
					<a class="btn btn-primary btn-sm" href={props.href} data-testid="pipeline-run-review">
						<span class="btn-label">review</span>
					</a>
				</Show>
			}
		/>
	);
};

export type RunListProps = {
	in_flight: PipelineRun[];
	recent: PipelineRun[];
	project_id: string;
};

export default function RunList(props: RunListProps) {
	const href = (run: PipelineRun): string => `/project/${props.project_id}/pipeline/runs/${run.id}`;
	const total = () => props.in_flight.length + props.recent.length;
	return (
		<Show
			when={total() > 0}
			fallback={
				<Empty size="sm" title="no runs yet" description="Runs for this package show up here once one starts." />
			}
		>
			<div class="stack stack-lg">
				<Show when={props.in_flight.length > 0}>
					<Section
						title="in flight"
						level={3}
						actions={<span class="text-xs text-faint">{props.in_flight.length}</span>}
					>
						<div class="pipeline-run-list">
							<For each={props.in_flight}>{(run) => <RunRow run={run} href={href(run)} />}</For>
						</div>
					</Section>
				</Show>
				<Show when={props.recent.length > 0}>
					<Section title="recent" level={3}>
						<div class="pipeline-run-list">
							<For each={props.recent}>{(run) => <RunRow run={run} href={href(run)} />}</For>
						</div>
					</Section>
				</Show>
			</div>
		</Show>
	);
}
