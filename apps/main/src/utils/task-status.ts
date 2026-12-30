import type { ApiResultError } from "@devpad/api";
import { getBrowserClient } from "@devpad/core/ui/client";
import type { TaskWithDetails } from "@devpad/schema";
import { log } from "@/lib/pulse";
import { format_date } from "@/utils/time-utils";

export type Progress = TaskWithDetails["task"]["progress"];
export type Priority = TaskWithDetails["task"]["priority"];
export type Visibility = TaskWithDetails["task"]["visibility"];

// Progress state management
export const PROGRESS_OPTIONS = [
	{ value: "UNSTARTED", label: "not started" },
	{ value: "IN_PROGRESS", label: "in progress" },
	{ value: "COMPLETED", label: "completed" },
] as const;

export const PRIORITY_OPTIONS = [
	{ value: "LOW", label: "low" },
	{ value: "MEDIUM", label: "medium" },
	{ value: "HIGH", label: "high" },
] as const;

export const VISIBILITY_OPTIONS = [
	{ value: "PUBLIC", label: "public" },
	{ value: "PRIVATE", label: "private" },
	{ value: "HIDDEN", label: "hidden" },
	{ value: "ARCHIVED", label: "archived" },
	{ value: "DRAFT", label: "draft" },
	{ value: "DELETED", label: "deleted" },
] as const;

/** The priority to flag on a task card; finished work carries none. */
export function priority_flag_of(task: { priority: Priority; progress: Progress }): Priority | null {
	return task.progress === "COMPLETED" ? null : task.priority;
}

/**
 * A task is completion-locked when it is mirrored from a GitHub issue
 * (`locked_fields` non-empty, server-decided): github owns `done` (AD-7),
 * so the UI can never step such a task into COMPLETED — todo ↔ doing stays.
 */
export function is_completion_locked(task: { locked_fields?: readonly string[] } | null | undefined): boolean {
	return (task?.locked_fields?.length ?? 0) > 0;
}

/**
 * Get the next progress state when advancing a task. A locked task never
 * steps into COMPLETED (github owns that transition); UNSTARTED → IN_PROGRESS
 * stays user-owned.
 */
export function getNextProgress(currentProgress: Progress, locked = false): Progress | null {
	switch (currentProgress) {
		case "UNSTARTED":
			return "IN_PROGRESS";
		case "IN_PROGRESS":
			return locked ? null : "COMPLETED";
		case "COMPLETED":
			return null; // Cannot progress further
		default:
			return null;
	}
}

/**
 * Check if a task can be progressed (not already completed, and for a locked
 * task only while it has room left before the github-owned `done`)
 */
export function canProgress(progress: Progress, locked = false): boolean {
	return getNextProgress(progress, locked) !== null;
}

export type ProgressCallbacks = {
	onSuccess?: (progress: Progress) => void;
	onError?: (error: ApiResultError) => void;
};

/**
 * Update task progress via API
 */
export async function updateTaskProgress(
	taskId: string,
	ownerId: string,
	newProgress: Progress,
	onSuccess?: (progress: Progress) => void,
	onError?: (error: ApiResultError) => void,
): Promise<void> {
	const apiClient = getBrowserClient();
	const result = await apiClient.tasks.upsert({
		id: taskId,
		progress: newProgress,
		owner_id: ownerId,
	});
	if (!result.ok) {
		log.error("Error updating task progress", undefined, { error: result.error });
		onError?.(result.error);
		return;
	}
	onSuccess?.(newProgress);
}

/**
 * Advance task to next progress state. A completion-locked task stops at
 * IN_PROGRESS: no request is sent past it (github owns `done`, AD-7).
 */
export async function advanceTaskProgress(
	taskId: string,
	ownerId: string,
	currentProgress: Progress,
	callbacks: ProgressCallbacks = {},
	locked = false,
): Promise<void> {
	const nextProgress = getNextProgress(currentProgress, locked);
	if (!nextProgress) {
		log.warning("Cannot advance task progress: already at final state");
		return;
	}

	await updateTaskProgress(taskId, ownerId, nextProgress, callbacks.onSuccess, callbacks.onError);
}

const plural = (n: number, unit: string): string => `${String(n)} ${unit}${n === 1 ? "" : "s"}`;

/**
 * Due date relative to now: "in 3 hours", "2 days ago", then the house date
 * ("7 dec 2026") beyond two weeks. Units are pluralised correctly.
 */
export function formatDueDate(date: string | null): string {
	if (!date) return "no due date";

	const now = new Date();
	const due = new Date(date);
	const past = now.getTime() > due.getTime();
	const diff = Math.abs(due.getTime() - now.getTime());

	const minutes = Math.round(diff / (1000 * 60));
	const hours = Math.round(diff / (1000 * 60 * 60));
	const days = Math.round(diff / (1000 * 60 * 60 * 24));

	const span =
		minutes < 60
			? plural(minutes, "minute")
			: hours < 48
				? plural(hours, "hour")
				: days < 14
					? plural(days, "day")
					: null;
	if (span === null) return format_date(due);
	return past ? `${span} ago` : `in ${span}`;
}

/**
 * Get appropriate icon component name for progress state and type
 */
export function getProgressIconType(progress: Progress, type: "box" | "circle"): string {
	const baseType = type === "box" ? "Square" : "Circle";

	switch (progress) {
		case "UNSTARTED":
			return baseType; // Square or Circle
		case "IN_PROGRESS":
			return `${baseType}Dot`; // SquareDot or CircleDot
		case "COMPLETED":
			return `${baseType}Check`; // SquareCheck or CircleCheck
		default:
			return baseType;
	}
}

/**
 * Check if progress icon should be clickable
 */
export function isProgressClickable(progress: Progress, locked = false): boolean {
	if (progress === "COMPLETED") return false;
	if (locked && progress === "IN_PROGRESS") return false;
	return true;
}
