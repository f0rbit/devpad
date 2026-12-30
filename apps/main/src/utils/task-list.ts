import type { TaskWithDetails } from "@devpad/schema";

export const SORT_OPTIONS = ["upcoming", "recent", "priority", "progress"] as const;

export type SortOption = (typeof SORT_OPTIONS)[number];

export type TaskFilters = {
	sort: SortOption;
	search: string;
	project: string | null;
	tag: string | null;
};

export type EmptyReason = "no-tasks" | "no-match" | "all-completed";

/** The fields filtering and ordering read. */
export type ListedTask = {
	task: Pick<
		TaskWithDetails["task"],
		"id" | "title" | "progress" | "priority" | "visibility" | "end_time" | "updated_at" | "project_id"
	>;
	tags: string[];
};

export type TaskListView<T extends ListedTask = TaskWithDetails> = {
	tasks: T[];
	hidden_completed: number;
	empty: EmptyReason | null;
};

type Order = (a: ListedTask, b: ListedTask) => number;

const PRIORITY_RANK = { LOW: 0, MEDIUM: 1, HIGH: 2 } as const;
const PROGRESS_RANK = { UNSTARTED: 0, IN_PROGRESS: 1, COMPLETED: 2 } as const;
const UNLISTED: ReadonlySet<string> = new Set(["ARCHIVED", "DELETED", "HIDDEN"]);

const ZONED = /(?:z|[+-]\d\d:?\d\d)$/i;

/**
 * A stamp with a time but no zone is UTC (SQLite's `CURRENT_TIMESTAMP`). The
 * server and the browser must order cards identically or hydration breaks.
 */
const time_of = (stamp: string): number =>
	Date.parse(stamp.length <= 10 || ZONED.test(stamp) ? stamp : `${stamp.replace(" ", "T")}Z`);

const by_updated: Order = (a, b) => time_of(b.task.updated_at) - time_of(a.task.updated_at);

const by_priority: Order = (a, b) => PRIORITY_RANK[b.task.priority] - PRIORITY_RANK[a.task.priority];

const by_progress: Order = (a, b) => PROGRESS_RANK[b.task.progress] - PROGRESS_RANK[a.task.progress];

const due_time = (t: ListedTask): number =>
	t.task.end_time == null ? Number.MAX_SAFE_INTEGER : time_of(t.task.end_time);

const by_due: Order = (a, b) => due_time(a) - due_time(b);

const chain =
	(...orders: Order[]): Order =>
	(a, b) =>
		orders.reduce((result, order) => (result !== 0 ? result : order(a, b)), 0);

const ORDERS: Record<SortOption, Order> = {
	upcoming: chain(by_progress, by_priority, by_due, by_updated),
	recent: by_updated,
	priority: by_priority,
	progress: by_progress,
};

const matches = (filters: TaskFilters) => {
	const term = filters.search.toLowerCase();
	return (t: ListedTask): boolean =>
		t.task.title.toLowerCase().includes(term) &&
		(!filters.project || t.task.project_id === filters.project) &&
		(!filters.tag || t.tags.includes(filters.tag));
};

const empty_reason = (listable: number, matched: number, shown: number): EmptyReason | null => {
	if (shown > 0) return null;
	if (listable === 0) return "no-tasks";
	return matched === 0 ? "no-match" : "all-completed";
};

/** "upcoming" hides completed work; every sort hides archived, hidden and deleted tasks. */
export function list_tasks<T extends ListedTask>(tasks: readonly T[], filters: TaskFilters): TaskListView<T> {
	const listable = tasks.filter((t) => !UNLISTED.has(t.task.visibility));
	const matched = listable.filter(matches(filters));
	const shown = filters.sort === "upcoming" ? matched.filter((t) => t.task.progress !== "COMPLETED") : [...matched];
	return {
		tasks: shown.toSorted(ORDERS[filters.sort]),
		hidden_completed: matched.length - shown.length,
		empty: empty_reason(listable.length, matched.length, shown.length),
	};
}

export function list_tail(view: Pick<TaskListView<ListedTask>, "tasks" | "hidden_completed">): string {
	const count = `${String(view.tasks.length)} ${view.tasks.length === 1 ? "task" : "tasks"}`;
	return view.hidden_completed > 0 ? `${count} · ${String(view.hidden_completed)} completed hidden` : count;
}
