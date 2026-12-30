import { task_status_to_progress } from "./task-progress";

export type TaskCreateOptions = {
	title: string;
	project: string;
	summary?: string;
	description?: string;
	priority: string;
	status: string;
};

export const build_task_create_input = (options: TaskCreateOptions, owner_id: string) => ({
	title: options.title,
	project_id: options.project,
	summary: options.summary,
	description: options.description,
	priority: options.priority.toUpperCase(),
	progress: task_status_to_progress(options.status) ?? "UNSTARTED",
	owner_id,
});

export type MilestoneCreateOptions = {
	name: string;
	project: string;
	description?: string;
	targetTime?: string;
	targetVersion?: string;
};

export const build_milestone_create_input = (options: MilestoneCreateOptions) => ({
	name: options.name,
	project_id: options.project,
	description: options.description,
	target_time: options.targetTime,
	target_version: options.targetVersion,
});

export type GoalCreateOptions = {
	name: string;
	milestone: string;
	description?: string;
	targetTime?: string;
};

export const build_goal_create_input = (options: GoalCreateOptions) => ({
	name: options.name,
	milestone_id: options.milestone,
	description: options.description,
	target_time: options.targetTime,
});
