import type { Task, TaskLink } from "@devpad/schema";

/**
 * Pure helpers for packing a graph that is mostly unconnected: which tasks are
 * connected, how they split into components, what order the free cards take,
 * and where component boxes and the free-card grid go.
 */

export type Box = { readonly w: number; readonly h: number };
export type Offset = { readonly x: number; readonly y: number };

type Pair = readonly [string, string];

/** Every in-project relation: parent -> child, and links whose two ends are both loaded. */
const relations = (tasks: readonly Task[], links: readonly TaskLink[]): Pair[] => {
	const ids = new Set(tasks.map((task) => task.id));
	const parents = tasks.flatMap((task): Pair[] =>
		task.parent_id && ids.has(task.parent_id) ? [[task.parent_id, task.id]] : [],
	);
	const linked = links.flatMap((link): Pair[] =>
		link.dst_id && ids.has(link.src_id) && ids.has(link.dst_id) ? [[link.src_id, link.dst_id]] : [],
	);
	return [...parents, ...linked];
};

/** Splits `tasks` into connected components (in input order) and the isolates with no relation at all. */
export function partition_graph(
	tasks: readonly Task[],
	links: readonly TaskLink[],
): { readonly components: Task[][]; readonly isolates: Task[] } {
	const pairs = relations(tasks, links);
	const root_of = new Map<string, string>();
	const find = (id: string): string => {
		const next = root_of.get(id);
		if (next === undefined || next === id) return id;
		const root = find(next);
		root_of.set(id, root);
		return root;
	};
	for (const [a, b] of pairs) root_of.set(find(a), find(b));

	const connected = new Set(pairs.flat());
	const groups = new Map<string, Task[]>();
	for (const task of tasks) {
		if (!connected.has(task.id)) continue;
		const root = find(task.id);
		const group = groups.get(root);
		if (group) group.push(task);
		else groups.set(root, [task]);
	}
	return { components: [...groups.values()], isolates: tasks.filter((task) => !connected.has(task.id)) };
}

const PROGRESS_ORDER: Record<Task["progress"], number> = { IN_PROGRESS: 0, UNSTARTED: 1, COMPLETED: 2 };
const PRIORITY_ORDER: Record<Task["priority"], number> = { HIGH: 0, MEDIUM: 1, LOW: 2 };

const compare_text = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const due_key = (task: Task): string => task.end_time ?? "\uffff";

export const compare_tasks = (a: Task, b: Task): number =>
	PROGRESS_ORDER[a.progress] - PROGRESS_ORDER[b.progress] ||
	PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority] ||
	compare_text(due_key(a), due_key(b)) ||
	compare_text(a.rank, b.rank) ||
	compare_text(a.created_at, b.created_at) ||
	compare_text(a.id, b.id);

/**
 * The session's card order: ids already placed keep their place (a status
 * change must not reshuffle the grid), new tasks are appended in sorted order.
 */
export function stable_order(previous: readonly string[], tasks: readonly Task[]): string[] {
	const present = new Set(tasks.map((task) => task.id));
	const kept = previous.filter((id) => present.has(id));
	const known = new Set(kept);
	const added = tasks
		.filter((task) => !known.has(task.id))
		.toSorted(compare_tasks)
		.map((task) => task.id);
	return [...kept, ...added];
}

export type GridSpec = {
	readonly card_width: number;
	readonly gap: number;
};

export const grid_width = (columns: number, spec: GridSpec): number =>
	columns * (spec.card_width + spec.gap) - spec.gap;

/** Cards split into rows of `columns`. */
export const grid_rows = <T>(items: readonly T[], columns: number): T[][] =>
	Array.from({ length: Math.ceil(items.length / columns) }, (_, row) =>
		items.slice(row * columns, (row + 1) * columns),
	);

/** Each row is as tall as its tallest card. */
const grid_height = (heights: readonly number[], columns: number, spec: GridSpec): number =>
	grid_rows(heights, columns).reduce((sum, row) => sum + Math.max(...row) + spec.gap, -spec.gap);

/** How many card columns fit in `width`. */
export const columns_within = (width: number, spec: GridSpec): number =>
	Math.max(1, Math.floor((width + spec.gap) / (spec.card_width + spec.gap)));

/**
 * Columns for a grid on its own. If some column count shows everything at
 * `readable` scale or better, take the one that shows it largest; otherwise
 * fill the width at `readable` (the opening scale for content that doesn't
 * fit) so only vertical panning is needed.
 */
export function best_columns(
	heights: readonly number[],
	usable: Box,
	readable: number,
	heading_height: number,
	spec: GridSpec,
): number {
	const widest = Math.min(Math.max(1, heights.length), columns_within(usable.w / readable, spec));
	const scored = Array.from({ length: widest }, (_, index) => {
		const columns = index + 1;
		const fit = Math.min(
			usable.w / grid_width(columns, spec),
			usable.h / (grid_height(heights, columns, spec) + heading_height),
		);
		return { columns, scale: Math.min(1, fit) };
	});
	const best = scored.reduce((top, next) => (next.scale >= top.scale ? next : top));
	return best.scale >= readable ? best.columns : widest;
}

/** Shelf packing, tallest first. Returns one offset per box (input order) and the packed height. */
export function pack_shelves(
	boxes: readonly Box[],
	width: number,
	gap: number,
): { readonly offsets: Offset[]; readonly height: number } {
	const order = boxes.map((_, index) => index).toSorted((a, b) => boxes[b].h - boxes[a].h || a - b);
	const offsets: Offset[] = boxes.map(() => ({ x: 0, y: 0 }));
	let x = 0;
	let y = 0;
	let row = 0;
	for (const index of order) {
		const box = boxes[index];
		if (x > 0 && x + box.w > width) {
			y += row + gap;
			x = 0;
			row = 0;
		}
		offsets[index] = { x, y };
		x += box.w + gap;
		row = Math.max(row, box.h);
	}
	return { offsets, height: y + row };
}
