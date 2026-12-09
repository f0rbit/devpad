import { Step, Stepper } from "@f0rbit/ui";
import { For } from "solid-js";
import { type StageTrackStage, stage_statuses } from "./stage-track-model";

export type { StageTrackStage } from "./stage-track-model";

export type StageTrackProps = {
	stages: readonly StageTrackStage[];
	/** Name of the stage in flight; `null` when nothing is current (e.g. a finished run). */
	current: string | null;
	/** Stages counted as done from the start. Defaults to the current stage's index. */
	done_count?: number;
	/** The current stage waits on a human (awaiting approval, unconfirmed): it takes the warning tone. */
	attention?: boolean;
	orientation?: "horizontal" | "vertical";
	class?: string;
	"data-testid"?: string;
};

/** Run/stage progress on the library Stepper. Replaces the hand-rolled run-progress circles (phase 3). */
export function StageTrack(props: StageTrackProps) {
	const statuses = () => stage_statuses(props.stages, props.current, props.done_count);
	const step_class = (index: number) =>
		props.attention === true && statuses()[index] === "current" ? "stage-track-attention" : undefined;
	return (
		<Stepper orientation={props.orientation ?? "horizontal"} class={props.class} data-testid={props["data-testid"]}>
			<For each={props.stages}>
				{(stage, index) => (
					<Step
						title={stage.name}
						description={stage.description}
						status={statuses()[index()] ?? "upcoming"}
						number={index() + 1}
						class={step_class(index())}
						data-stage={stage.name}
						data-attention={step_class(index()) === undefined ? undefined : "true"}
					/>
				)}
			</For>
		</Stepper>
	);
}
