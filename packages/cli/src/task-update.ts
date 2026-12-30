import { type TaskProgress, task_status_to_progress } from "./task-progress";

export type TaskUpdateOptions = {
	status?: string;
	title?: string;
	summary?: string;
	description?: string;
	priority?: string;
};

export type TaskUpdateInput = {
	id: string;
	title?: string;
	summary?: string;
	description?: string;
	priority?: string;
	progress?: TaskProgress;
};

export function build_task_update_input(id: string, options: TaskUpdateOptions): TaskUpdateInput | null {
	const { status, title, summary, description, priority } = options;
	if (!status && !title && !summary && !description && !priority) return null;

	return {
		id,
		title: options.title,
		summary: options.summary,
		description: options.description,
		priority: options.priority ? options.priority.toUpperCase() : undefined,
		progress: task_status_to_progress(options.status),
	};
}
