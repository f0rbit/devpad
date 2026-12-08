import type { StepStatus } from "@f0rbit/ui";

export type StageTrackStage = {
	name: string;
	/** Optional secondary line under the stage name, e.g. "manual gate". */
	description?: string;
};

/** Pure: the Stepper status for each stage. Done stages precede the current one; the rest are upcoming. */
export const stage_statuses = (
	stages: readonly StageTrackStage[],
	current: string | null,
	done_count?: number,
): StepStatus[] => {
	const current_index = current === null ? -1 : stages.findIndex((stage) => stage.name === current);
	const done = done_count ?? Math.max(current_index, 0);
	return stages.map((_, index) => {
		if (index < done) return "completed";
		if (index === current_index) return "current";
		return "upcoming";
	});
};
