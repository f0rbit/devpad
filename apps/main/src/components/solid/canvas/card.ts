import type { Task, TaskIssueRead, TaskLink } from "@devpad/schema";
import { compare_tasks } from "./pack";

/**
 * What a card says, derived from the loaded graph, and therefore how tall it
 * is. `layout.ts` reserves `card_height` and `canvas-node.tsx` draws it.
 */

export type CardTask = Task & { readonly issue?: TaskIssueRead | null };

export type Upstream = Readonly<Partial<Record<string, readonly unknown[]>>>;

export type EdgeFacts = {
	readonly blocked: boolean;
	/** Had blockers and every one is done: the only time "ready" says something. */
	readonly ready: boolean;
	/** Nothing stands in the way, whether or not anything ever did. */
	readonly actionable: boolean;
};

export const NO_EDGE_FACTS: EdgeFacts = { blocked: false, ready: false, actionable: false };

/*
 * Every part of a card has a fixed height in `main.css`, so its height follows
 * from which parts it has and never from how long any text is: the title keeps
 * two lines, each chip row is one unwrapped line, each GitHub or upstream line
 * one more.
 */
export const CLINE_H = 31;
/** Card borders, head padding, two title lines, the divider and the footer padding. */
const BASE_H = 2 + 12 + 36 + 1 + 14;
const KIND_LINE_H = 18;
const CHIP_ROW_H = 20;
const CHIP_ROW_GAP = 4;

export function edge_facts(
	tasks: readonly Task[],
	links: readonly TaskLink[],
	upstream: Upstream,
	now = new Date().toISOString(),
): Map<string, EdgeFacts> {
	const known = new Set(tasks.map((t) => t.id));
	const open = new Set(tasks.filter((t) => t.progress !== "COMPLETED").map((t) => t.id));
	const blockers = links.flatMap((link) =>
		link.kind === "blocks" && link.dst_id && known.has(link.src_id) ? [{ src: link.src_id, dst: link.dst_id }] : [],
	);
	const had_blockers = new Set(blockers.map((b) => b.dst));
	const blocked = new Set(blockers.filter((b) => open.has(b.src)).map((b) => b.dst));
	const with_open_children = new Set(tasks.flatMap((t) => (t.parent_id && open.has(t.id) ? [t.parent_id] : [])));

	return new Map(
		tasks.map((task) => {
			const actionable =
				open.has(task.id) &&
				(!task.start_time || task.start_time <= now) &&
				!with_open_children.has(task.id) &&
				!blocked.has(task.id) &&
				(upstream[task.id]?.length ?? 0) === 0;
			const facts = { blocked: blocked.has(task.id), ready: actionable && had_blockers.has(task.id), actionable };
			return [task.id, facts] as const;
		}),
	);
}

/** What the opening view must contain, most important first: work in progress, else actionable or high-priority work. */
export function active_tasks(tasks: readonly Task[], facts: ReadonlyMap<string, EdgeFacts>): Task[] {
	const open = tasks.filter((t) => t.progress !== "COMPLETED");
	const doing = open.filter((t) => t.progress === "IN_PROGRESS");
	const pool = doing.length > 0 ? doing : open.filter((t) => facts.get(t.id)?.actionable || t.priority === "HIGH");
	return pool.toSorted(compare_tasks);
}

/** A free card's kind line is noise unless the kind says something. */
export const shows_kind = (task: Task, unlinked: boolean): boolean =>
	!unlinked || task.kind !== "task" || task.stage !== null;

export type Chip = "status" | "priority" | "edge" | "due" | "issue" | "upstream" | "icons";

export type CardContext = {
	readonly facts: EdgeFacts;
	readonly waits_upstream: boolean;
};

/**
 * Which chips share a footer row, so that each row fits the card's width: the
 * one place that decides it, for both the reserved height and the drawn card.
 * Reviews arrive after layout, so "waiting on you" never adds a row: it takes
 * the `edge` chip's place, or the priority's when the card has no edge chip.
 */
export function chip_rows(task: CardTask, context: CardContext): Chip[][] {
	const open = task.progress !== "COMPLETED";
	const priority = open && task.priority !== "LOW";
	const edge = context.facts.blocked || context.facts.ready;
	const rows: Chip[][] = [
		["status", ...(priority ? (["priority"] as const) : edge ? (["edge"] as const) : []), "icons"],
		[...(open && task.end_time ? (["due"] as const) : []), ...(task.issue ? (["issue"] as const) : [])],
		[...(priority && edge ? (["edge"] as const) : []), ...(context.waits_upstream ? (["upstream"] as const) : [])],
	];
	return rows.filter((row) => row.length > 0);
}

export function card_height(task: CardTask, context: CardContext & { readonly unlinked: boolean }): number {
	const rows = chip_rows(task, context).length;
	const clines = (task.issue ? 1 : 0) + (context.waits_upstream ? 1 : 0);
	const kind = shows_kind(task, context.unlinked) ? KIND_LINE_H : 0;
	return BASE_H + kind + rows * CHIP_ROW_H + (rows - 1) * CHIP_ROW_GAP + clines * CLINE_H;
}
