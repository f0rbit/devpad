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

/**
 * Get the next progress state when advancing a task
 */
export function getNextProgress(currentProgress: Progress): Progress | null {
	switch (currentProgress) {
		case "UNSTARTED":
			return "IN_PROGRESS";
		case "IN_PROGRESS":
			return "COMPLETED";
		case "COMPLETED":
			return null; // Cannot progress further
		default:
			return null;
	}
}

/**
 * Check if a task can be progressed (not already completed)
 */
export function canProgress(progress: Progress): boolean {
	return progress !== "COMPLETED";
}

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
 * Advance task to next progress state
 */
export async function advanceTaskProgress(
	taskId: string,
	ownerId: string,
	currentProgress: Progress,
	onSuccess?: (progress: Progress) => void,
	onError?: (error: ApiResultError) => void,
): Promise<void> {
	const nextProgress = getNextProgress(currentProgress);
	if (!nextProgress) {
		log.warning("Cannot advance task progress: already at final state");
		return;
	}

	await updateTaskProgress(taskId, ownerId, nextProgress, onSuccess, onError);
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
export function isProgressClickable(progress: Progress): boolean {
	return progress !== "COMPLETED";
}
