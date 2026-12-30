import type { ApiResultError, ReviewItem } from "@devpad/api";
import type { Task } from "@devpad/schema";
import { project_list_href } from "@/utils/project-view";
import { is_completion_locked } from "@/utils/task-status";

type PendingReviews = () => Promise<{ ok: true; value: { items: readonly ReviewItem[] } } | { ok: false }>;

/**
 * True when a status control must open the decision instead of stepping the
 * task. A failed lookup counts as pending: the decision view shows why.
 */
export async function awaits_signoff(
	task: Pick<Task, "id" | "kind" | "progress">,
	load: PendingReviews,
): Promise<boolean> {
	if (task.kind !== "approval" || task.progress === "COMPLETED") return false;
	const result = await load();
	return result.ok ? pending_signoff_of(result.value.items, task.id) !== null : true;
}

/** The server's refusal, for a sign-off requested after the control's own check. */
export const is_signoff_required = (error: ApiResultError): boolean => error.details?.code === "signoff_required";

/** Where an approval task is decided; its own page when it has no project. */
export const decision_href = (slug: string | null, task_id: string): string =>
	slug === null
		? `/todo/${encodeURIComponent(task_id)}`
		: `${project_list_href(slug, "parent")}&node=${encodeURIComponent(task_id)}`;

type SignOffTask = Pick<Task, "id" | "kind" | "progress" | "stage"> & { locked_fields?: readonly string[] };

/** A human task is completed; an approval task is finished by deciding its sign-off. */
export function sign_off_action(task: SignOffTask): "complete" | "decide" | null {
	if (task.progress === "COMPLETED" || is_completion_locked(task)) return null;
	if (task.kind === "approval") return "decide";
	return task.kind === "human" ? "complete" : null;
}

export const pending_signoff_of = (items: readonly ReviewItem[], task_id: string): ReviewItem | null =>
	items.find((item) => item.kind === "signoff" && item.task_id === task_id) ?? null;

/** True when the task's own checkpoint card already offers this decision. */
export const card_covers = (task: SignOffTask, item: ReviewItem): boolean =>
	(task.stage === "plan" || task.stage === "review") && item.path.endsWith(`?node=${task.id}`);
