import { StageTrack, type StageTrackStage } from "@devpad/core/ui";
import type { PipelineRun, RunStatus } from "@devpad/schema";
import { Banner, Empty } from "@f0rbit/ui";
import { Show } from "solid-js";
import IslandBoundary, { report_island_error } from "@/components/solid/pipelines/island-boundary";
import { ROLLOUT_READ_ERROR, read_rollout, stages_for_run } from "@/utils/pipeline-plan";

type RunProgressProps = {
	run: PipelineRun;
};

/** The current stage's secondary line while it waits on a human — amber in the track. */
const WAITING_NOTE: Partial<Record<RunStatus, string>> = {
	awaiting_approval: "waiting on you",
	unconfirmed: "outcome unknown",
};

const RunProgressContent = (props: RunProgressProps) => {
	// `resolved_rollout` is an already-parsed object on the wire (drizzle
	// `mode: "json"`). Never JSON.parse it — the silent catch that swallowed
	// that throw is why the stage circles rendered empty.
	const rollout_read = read_rollout(props.run.resolved_rollout);
	if (!rollout_read.ok) {
		report_island_error(
			{ component: "RunProgress", run_id: props.run.id, package_id: props.run.package_id },
			new Error(`resolved_rollout read failed: ${rollout_read.reason}`),
		);
	}

	const progress = () => (rollout_read.ok ? stages_for_run(props.run, rollout_read.value) : null);
	const waiting = () => WAITING_NOTE[props.run.status];
	const current = () => {
		const p = progress();
		if (p === null || p.current_index < 0) return null;
		return p.stages[p.current_index] ?? null;
	};
	const stages = (): StageTrackStage[] =>
		(progress()?.stages ?? []).map((name) => ({
			name,
			description: name === current() ? waiting() : undefined,
		}));

	return (
		<div class="stack stack-sm">
			<Show when={!rollout_read.ok}>
				<Banner tone="error" size="compact" data-testid="run-progress-read-error">
					{ROLLOUT_READ_ERROR}
				</Banner>
			</Show>
			<Show when={rollout_read.ok}>
				<Show
					when={stages().length > 0}
					fallback={
						<Empty
							size="sm"
							title="no stage list"
							description="The rollout plan names no stages and the run doesn't record one."
						/>
					}
				>
					<StageTrack
						stages={stages()}
						current={current()}
						done_count={progress()?.done_count}
						attention={waiting() !== undefined}
						class="run-stage-track"
						data-testid="run-stage-track"
					/>
				</Show>
			</Show>
		</div>
	);
};

export default function RunProgress(props: RunProgressProps) {
	return (
		<IslandBoundary component="RunProgress" run_id={props.run.id} package_id={props.run.package_id}>
			<RunProgressContent {...props} />
		</IslandBoundary>
	);
}
