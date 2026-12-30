import dagre, { type GraphLabel, type NodeLabel } from "@dagrejs/dagre";
import type { Task, TaskLink } from "@devpad/schema";
import {
	type CameraLevel,
	type ContentBounds,
	FRAME_MARGIN,
	FRAME_TOP_INSET,
	READABLE_SCALE,
	type ViewportSize,
} from "./camera";
import {
	best_columns,
	columns_within,
	type GridSpec,
	type Offset,
	pack_shelves,
	partition_graph,
	stable_order,
} from "./pack";

export type NodeSize = { readonly width: number; readonly height: number };

/** Fold kinds (goal/milestone) show a title at every LOD (even `map`) instead of collapsing to a bare dot. */
export const FOLD_KINDS: ReadonlySet<Task["kind"]> = new Set(["milestone", "goal"]);

/**
 * The reserved AND drawn card box at every LOD: a two-line title, the kind
 * line and two rows of footer chips. A card with GitHub/upstream lines is
 * taller by `CLINE_H` per line, reserved per task (`LaidOutNode.h`), so what
 * dagre and the grid reserve is always what `canvas-node.tsx` draws.
 */
export const CANVAS_NODE_W = 240;
export const CANVAS_NODE_H = 136;
export const CLINE_H = 31;

const GRID: GridSpec = { card: { w: CANVAS_NODE_W, h: CANVAS_NODE_H }, gap: 16 };
const COMPONENT_GAP = 64;
const UNLINKED_LABEL_H = 28;
/** Assumed viewport before the real one is measured (SSR, unit tests). */
const DEFAULT_VIEWPORT: ViewportSize = { width: 1200, height: 800 };

export function node_size_for(_kind: Task["kind"]): NodeSize {
	return { width: CANVAS_NODE_W, height: CANVAS_NODE_H };
}

/**
 * `hierarchy` is a structural edge derived from `parent_id` — never a row in
 * `task_link` — so it isn't part of `TASK_LINK_KINDS`. It's added so dagre's
 * ranking follows the goal -> milestone -> task -> subtask tree; the surface
 * renders it as a thin/muted line with no arrowhead.
 */
export type EdgeKind = TaskLink["kind"] | "hierarchy";

/**
 * dagre's own rank direction, chosen per graph by `layout_graph`. dagre owns
 * BOTH node positions AND edge routing inside a connected component; the
 * packer only ever translates a whole component together with its edge paths.
 */
export type LayoutOrientation = "LR" | "TB";

export type LaidOutNode = { readonly task: Task; readonly x: number; readonly y: number; readonly h?: number };
export type LaidOutEdge = {
	readonly id: string;
	readonly kind: EdgeKind;
	readonly points: readonly { x: number; y: number }[];
	readonly src_id: string;
	readonly dst_id: string;
};
/** The free-card grid's heading: how many tasks it holds and where its baseline sits (world coords). */
export type UnlinkedLabel = { readonly count: number; readonly x: number; readonly y: number };
/** The free-card grid's top-left corner and column count. */
export type FreeGrid = { readonly x: number; readonly y: number; readonly columns: number };

export type GraphLayout = {
	readonly nodes: readonly LaidOutNode[];
	readonly edges: readonly LaidOutEdge[];
	readonly bounds: ContentBounds;
	readonly rankdir: LayoutOrientation;
	/** Task ids of each connected component. */
	readonly components?: readonly (readonly string[])[];
	/** Tasks with no in-project parent, child or link; they sit in the grid. */
	readonly isolates?: ReadonlySet<string>;
	readonly grid?: FreeGrid | null;
	readonly unlinked?: UnlinkedLabel | null;
};

export type LayoutOptions = {
	/** The session's card order for the free grid (see `stable_order`); defaults to the sorted order. */
	readonly order?: readonly string[];
	/** Extra card height per task id (GitHub/upstream lines). */
	readonly extra_height?: ReadonlyMap<string, number>;
};

type EdgeLabel = {
	kind: EdgeKind;
	id: string;
	src_id: string;
	dst_id: string;
	points?: { x: number; y: number }[];
};

const hierarchy_edge_id = (parent_id: string, child_id: string): string => `hierarchy:${parent_id}:${child_id}`;

const EMPTY_BOUNDS: ContentBounds = { x: 0, y: 0, w: 0, h: 0 };
export const EMPTY_LAYOUT: GraphLayout = { nodes: [], edges: [], bounds: EMPTY_BOUNDS, rankdir: "LR" };

/** Above this many tasks, running dagre TWICE just to compare orientations isn't worth it — `LR` it is. */
const ORIENTATION_COMPARE_TASK_CAP = 500;

const height_of = (id: string, extra: ReadonlyMap<string, number> | undefined): number =>
	CANVAS_NODE_H + (extra?.get(id) ?? 0);

type Piece = { readonly nodes: LaidOutNode[]; readonly edges: LaidOutEdge[] };

/** One dagre pass over one connected component. */
function run_dagre(
	tasks: readonly Task[],
	links: readonly TaskLink[],
	rankdir: LayoutOrientation,
	extra: ReadonlyMap<string, number> | undefined,
): Piece {
	// `multigraph: true` — a hierarchy edge and a task_link edge can share the
	// same (parent, child) pair. `acyclicer: "greedy"` keeps dagre robust if a
	// future edge source ever introduces a cycle.
	const g = new dagre.graphlib.Graph<GraphLabel, NodeLabel, EdgeLabel>({ multigraph: true });
	g.setGraph({
		rankdir,
		nodesep: Math.round(CANVAS_NODE_W * 0.3),
		ranksep: Math.round(CANVAS_NODE_W * 0.4),
		acyclicer: "greedy",
	});

	const id_set = new Set(tasks.map((task) => task.id));
	for (const task of tasks) g.setNode(task.id, { width: CANVAS_NODE_W, height: height_of(task.id, extra) });

	// Hierarchy edges first, so dagre's rank assignment follows the task tree.
	for (const task of tasks) {
		if (!task.parent_id || !id_set.has(task.parent_id)) continue;
		const id = hierarchy_edge_id(task.parent_id, task.id);
		g.setEdge(task.parent_id, task.id, { kind: "hierarchy", id, src_id: task.parent_id, dst_id: task.id }, id);
	}
	for (const link of links) {
		if (!link.dst_id || !id_set.has(link.src_id) || !id_set.has(link.dst_id)) continue;
		g.setEdge(
			link.src_id,
			link.dst_id,
			{ kind: link.kind, id: link.id, src_id: link.src_id, dst_id: link.dst_id },
			link.id,
		);
	}
	dagre.layout(g);

	const nodes: LaidOutNode[] = tasks.map((task) => {
		const pos = g.node(task.id);
		return { task, x: pos.x ?? 0, y: pos.y ?? 0, h: height_of(task.id, extra) };
	});
	const edges: LaidOutEdge[] = g.edges().map((e) => {
		const label = g.edge(e);
		return { id: label.id, kind: label.kind, points: label.points ?? [], src_id: label.src_id, dst_id: label.dst_id };
	});
	return { nodes, edges };
}

function bounds_for(nodes: readonly LaidOutNode[]): ContentBounds {
	const min_x = Math.min(...nodes.map((node) => node.x - CANVAS_NODE_W / 2));
	const max_x = Math.max(...nodes.map((node) => node.x + CANVAS_NODE_W / 2));
	const min_y = Math.min(...nodes.map((node) => node.y - (node.h ?? CANVAS_NODE_H) / 2));
	const max_y = Math.max(...nodes.map((node) => node.y + (node.h ?? CANVAS_NODE_H) / 2));
	return { x: min_x, y: min_y, w: max_x - min_x, h: max_y - min_y };
}

/** `bounds_for` plus the grid heading above the free cards. */
function content_bounds(nodes: readonly LaidOutNode[], grid: FreeGrid | null | undefined): ContentBounds {
	const cards = bounds_for(nodes);
	if (!grid) return cards;
	const x = Math.min(cards.x, grid.x);
	const y = Math.min(cards.y, grid.y - UNLINKED_LABEL_H);
	return { x, y, w: cards.x + cards.w - x, h: cards.y + cards.h - y };
}

const translate = (piece: Piece, by: Offset): Piece => ({
	nodes: piece.nodes.map((node) => ({ ...node, x: node.x + by.x, y: node.y + by.y })),
	edges: piece.edges.map((edge) => ({ ...edge, points: edge.points.map((p) => ({ x: p.x + by.x, y: p.y + by.y })) })),
});

/** Row-major cards in `columns` columns; each row is as tall as its tallest card. */
function grid_nodes(
	tasks: readonly Task[],
	grid: FreeGrid,
	extra: ReadonlyMap<string, number> | undefined,
): LaidOutNode[] {
	const rows = Array.from({ length: Math.ceil(tasks.length / grid.columns) }, (_, row) =>
		tasks.slice(row * grid.columns, (row + 1) * grid.columns),
	);
	let top = grid.y;
	return rows.flatMap((row) => {
		const row_top = top;
		top += Math.max(...row.map((task) => height_of(task.id, extra))) + GRID.gap;
		return row.map((task, column) => ({
			task,
			x: grid.x + column * (CANVAS_NODE_W + GRID.gap) + CANVAS_NODE_W / 2,
			y: row_top + height_of(task.id, extra) / 2,
			h: height_of(task.id, extra),
		}));
	});
}

/**
 * Connected components are dagre-laid-out on their own and shelf-packed;
 * everything unconnected goes in a card grid under them, its column count
 * fitted to the viewport.
 */
function assemble(
	components: readonly (readonly Task[])[],
	isolates: readonly Task[],
	links: readonly TaskLink[],
	rankdir: LayoutOrientation,
	viewport: ViewportSize,
	extra: ReadonlyMap<string, number> | undefined,
): GraphLayout {
	const usable = {
		w: viewport.width - FRAME_MARGIN * 2,
		h: viewport.height - FRAME_MARGIN * 2 - FRAME_TOP_INSET,
	};
	const pieces = components.map((tasks) => run_dagre(tasks, links, rankdir, extra));
	const boxes = pieces.map((piece) => bounds_for(piece.nodes));
	const area = boxes.reduce((sum, box) => sum + (box.w + COMPONENT_GAP) * (box.h + COMPONENT_GAP), 0);
	const shelf_width = Math.max(
		usable.w / READABLE_SCALE,
		Math.sqrt(area * (usable.w / Math.max(1, usable.h))),
		...boxes.map((box) => box.w),
	);
	const shelves = pack_shelves(boxes, shelf_width, COMPONENT_GAP);
	const placed = pieces.map((piece, index) =>
		translate(piece, {
			x: shelves.offsets[index].x - boxes[index].x,
			y: shelves.offsets[index].y - boxes[index].y,
		}),
	);

	const packed_width = Math.max(0, ...boxes.map((box, index) => shelves.offsets[index].x + box.w));
	const columns =
		boxes.length === 0
			? best_columns(isolates.length, usable, READABLE_SCALE, UNLINKED_LABEL_H, GRID)
			: Math.min(isolates.length, columns_within(Math.max(packed_width, usable.w), GRID));
	const grid: FreeGrid | null =
		isolates.length === 0
			? null
			: { x: 0, y: (boxes.length === 0 ? 0 : shelves.height + COMPONENT_GAP) + UNLINKED_LABEL_H, columns };

	const nodes = [...placed.flatMap((piece) => piece.nodes), ...(grid ? grid_nodes(isolates, grid, extra) : [])];
	return {
		nodes,
		edges: placed.flatMap((piece) => piece.edges),
		bounds: content_bounds(nodes, grid),
		rankdir,
		components: components.map((tasks) => tasks.map((task) => task.id)),
		isolates: new Set(isolates.map((task) => task.id)),
		grid,
		unlinked: grid ? { count: isolates.length, x: grid.x, y: grid.y - 8 } : null,
	};
}

/** How much of `viewport` a `bounds`-sized forest would occupy at its best uniform-scale fit — only used to COMPARE `LR`/`TB`. */
function fit_scale_for(bounds: ContentBounds, viewport: ViewportSize): number {
	if (bounds.w <= 0 || bounds.h <= 0) return 0;
	return Math.min(viewport.width / bounds.w, viewport.height / bounds.h);
}

/**
 * Layered (dagre) layout — NEVER force-directed — plus packing for whatever
 * has no relation at all.
 *
 * `viewport`, when given, sizes the grid and picks `rankdir` by comparing each
 * candidate's fit (ties -> `LR`). Omitted, degenerate, above
 * `ORIENTATION_COMPARE_TASK_CAP` tasks or with nothing connected yields `LR`.
 */
export function layout_graph(
	tasks: readonly Task[],
	links: readonly TaskLink[],
	_node_size: NodeSize = { width: CANVAS_NODE_W, height: CANVAS_NODE_H },
	viewport?: ViewportSize,
	options: LayoutOptions = {},
): GraphLayout {
	if (tasks.length === 0) return EMPTY_LAYOUT;

	const parts = partition_graph(tasks, links);
	const by_id = new Map(parts.isolates.map((task) => [task.id, task]));
	const isolates = stable_order(options.order ?? [], parts.isolates).flatMap((id) => by_id.get(id) ?? []);
	const measured = viewport && viewport.width > 0 && viewport.height > 0 ? viewport : undefined;
	const build = (rankdir: LayoutOrientation) =>
		assemble(parts.components, isolates, links, rankdir, measured ?? DEFAULT_VIEWPORT, options.extra_height);

	const lr = build("LR");
	if (!measured || tasks.length > ORIENTATION_COMPARE_TASK_CAP || parts.components.length === 0) return lr;
	const tb = build("TB");
	return fit_scale_for(tb.bounds, measured) > fit_scale_for(lr.bounds, measured) ? tb : lr;
}

export type ViewPin = { readonly x: number; readonly y: number };

/** Fixed offset an un-pinned, unranked agent-created node is placed at, relative to its parent. */
const AGENT_PLACEMENT_OFFSET = { dx: CANVAS_NODE_W * 0.7, dy: CANVAS_NODE_H * 0.9 };

const overlaps = (a: LaidOutNode, b: LaidOutNode): boolean =>
	Math.abs(a.x - b.x) < CANVAS_NODE_W && Math.abs(a.y - b.y) < ((a.h ?? CANVAS_NODE_H) + (b.h ?? CANVAS_NODE_H)) / 2;

/**
 * Free grid cards sitting under a pinned card move to the first clear slot
 * after the grid. Every other card keeps its slot, so pinning one card never
 * reshuffles the rest.
 */
function avoid_pins(
	nodes: readonly LaidOutNode[],
	layout: GraphLayout,
	pins: Readonly<Partial<Record<string, ViewPin>>>,
): readonly LaidOutNode[] {
	const grid = layout.grid;
	const isolates = layout.isolates;
	if (!grid || !isolates) return nodes;
	const pinned = nodes.filter((node) => pins[node.task.id]);
	if (pinned.length === 0) return nodes;

	const pitch = Math.max(...nodes.filter((n) => isolates.has(n.task.id)).map((n) => n.h ?? CANVAS_NODE_H)) + GRID.gap;
	const bottom = Math.max(
		...layout.nodes.filter((n) => isolates.has(n.task.id)).map((n) => n.y + (n.h ?? CANVAS_NODE_H) / 2),
	);
	let slot = 0;
	const next_clear = (node: LaidOutNode): LaidOutNode => {
		const column = slot % grid.columns;
		const row = Math.floor(slot / grid.columns);
		slot += 1;
		const moved = {
			...node,
			x: grid.x + column * (CANVAS_NODE_W + GRID.gap) + CANVAS_NODE_W / 2,
			y: bottom + GRID.gap + row * pitch + (node.h ?? CANVAS_NODE_H) / 2,
		};
		return pinned.some((pin) => overlaps(moved, pin)) ? next_clear(node) : moved;
	};

	return nodes.map((node) => {
		const free = isolates.has(node.task.id) && !pins[node.task.id];
		return free && pinned.some((pin) => overlaps(node, pin)) ? next_clear(node) : node;
	});
}

/**
 * Applies view-state pins (drag overrides, last-write-wins). For any UNPINNED
 * agent-created task (`created_by === "api"`) with a parent in the same
 * layout, `programmaticIds` marks it — but its POSITION is only overridden
 * with the "beside its parent" offset when dagre never ranked it against that
 * parent. This function must never REPLACE a rank dagre already computed.
 *
 * Any node whose final position differs from the laid-out one drops dagre's
 * routed `points` for every edge touching it, in favour of a 2-point route, so
 * no bend is left hanging at its old location.
 */
export function apply_view_overrides(
	layout: GraphLayout,
	_node_size: NodeSize = { width: CANVAS_NODE_W, height: CANVAS_NODE_H },
	pins: Readonly<Partial<Record<string, ViewPin>>> = {},
): GraphLayout & { readonly programmaticIds: ReadonlySet<string> } {
	if (layout.nodes.length === 0) return { ...layout, programmaticIds: new Set() };

	// Resolve pins first — agent placement reads the PARENT's pin-aware position.
	const resolved = new Map(
		layout.nodes.map((node) => {
			const pin = pins[node.task.id];
			return [node.task.id, pin ? { x: pin.x, y: pin.y } : { x: node.x, y: node.y }] as const;
		}),
	);
	const hierarchy_connected = new Set(
		layout.edges.filter((edge) => edge.kind === "hierarchy").map((edge) => `${edge.src_id}:${edge.dst_id}`),
	);
	const programmaticIds = new Set<string>();
	const sibling_count = new Map<string, number>();

	const placed: LaidOutNode[] = layout.nodes.map((node) => {
		const pin = pins[node.task.id];
		if (pin) return { ...node, x: pin.x, y: pin.y };

		const parent_id = node.task.parent_id;
		const parent_pos = parent_id ? resolved.get(parent_id) : undefined;
		if (node.task.created_by !== "api" || !parent_pos || !parent_id) return node;

		programmaticIds.add(node.task.id);
		if (hierarchy_connected.has(`${parent_id}:${node.task.id}`)) return node; // dagre already ranked it

		const index = sibling_count.get(parent_id) ?? 0;
		sibling_count.set(parent_id, index + 1);
		return {
			...node,
			x: parent_pos.x + AGENT_PLACEMENT_OFFSET.dx,
			y: parent_pos.y + AGENT_PLACEMENT_OFFSET.dy + index * ((node.h ?? CANVAS_NODE_H) + 16),
		};
	});
	const nodes = avoid_pins(placed, layout, pins);

	const moved_ids = new Set(
		nodes
			.filter((node, i) => node.x !== layout.nodes[i]?.x || node.y !== layout.nodes[i]?.y)
			.map((node) => node.task.id),
	);
	const by_id = new Map(nodes.map((node) => [node.task.id, node]));
	const edges: LaidOutEdge[] = layout.edges.map((edge) => {
		if (!moved_ids.has(edge.src_id) && !moved_ids.has(edge.dst_id)) return edge;
		const src = by_id.get(edge.src_id);
		const dst = by_id.get(edge.dst_id);
		if (!src || !dst) return edge;
		return { ...edge, points: direct_route(src, dst) };
	});

	return { ...layout, nodes, edges, bounds: content_bounds(nodes, layout.grid), programmaticIds };
}

type Point = { readonly x: number; readonly y: number };

/**
 * The shape an edge endpoint clips against — a rect for `neighborhood`/
 * `node`/`detail` (and a fold kind's `map` pill), a circle for a non-fold
 * kind's `map` dot.
 */
export type ClipShape =
	| { readonly kind: "box"; readonly width: number; readonly height: number }
	| { readonly kind: "circle"; readonly radius: number };

/** Keep in sync with `.canvas-node[data-lod="map"]`'s `scale(clamp(...))` rules in `main.css`. */
const MAP_DOT_RADIUS_WORLD = 18;

function map_dot_local_scale_clamp(canvas_scale: number): number {
	return Math.min(0.55, Math.max(0.14, 2.2 / (CANVAS_NODE_W * Math.max(canvas_scale, 1e-6))));
}

function map_fold_local_scale_clamp(canvas_scale: number): number {
	return Math.min(0.7, Math.max(0.3, 1.4 / (CANVAS_NODE_W * Math.max(canvas_scale, 1e-6))));
}

/** The ACTUAL rendered shape for `task` at `level`/`canvas_scale`, so an edge clips to what is on screen. */
export function shape_for(task: Task, level: CameraLevel, canvas_scale: number, height = CANVAS_NODE_H): ClipShape {
	const size = node_size_for(task.kind);
	if (level !== "map") return { kind: "box", width: size.width, height };
	if (FOLD_KINDS.has(task.kind)) {
		const local = map_fold_local_scale_clamp(canvas_scale);
		return { kind: "box", width: size.width * local, height: size.height * local };
	}
	return { kind: "circle", radius: MAP_DOT_RADIUS_WORLD * map_dot_local_scale_clamp(canvas_scale) };
}

/** Where a ray from `center` toward `toward` crosses the border of an axis-aligned box. */
function clip_to_box(center: Point, half_w: number, half_h: number, toward: Point): Point {
	const dx = toward.x - center.x;
	const dy = toward.y - center.y;
	if (dx === 0 && dy === 0) return center;
	const scale = Math.min(
		dx !== 0 ? half_w / Math.abs(dx) : Number.POSITIVE_INFINITY,
		dy !== 0 ? half_h / Math.abs(dy) : Number.POSITIVE_INFINITY,
	);
	return { x: center.x + dx * scale, y: center.y + dy * scale };
}

/** Where a ray from `center` toward `toward` crosses a circle of `radius` centered on `center`. */
function clip_to_circle(center: Point, radius: number, toward: Point): Point {
	const dx = toward.x - center.x;
	const dy = toward.y - center.y;
	const dist = Math.hypot(dx, dy);
	if (dist === 0) return center;
	const scale = radius / dist;
	return { x: center.x + dx * scale, y: center.y + dy * scale };
}

function clip_to_shape(center: Point, shape: ClipShape, toward: Point): Point {
	return shape.kind === "circle"
		? clip_to_circle(center, shape.radius, toward)
		: clip_to_box(center, shape.width / 2, shape.height / 2, toward);
}

/** A raw, unclipped 2-point [src, dst] route — the replacement for a moved node's stale dagre `points`. */
export function direct_route(src: Point, dst: Point): Point[] {
	return [
		{ x: src.x, y: src.y },
		{ x: dst.x, y: dst.y },
	];
}

/**
 * Re-anchors the first/last point to where the line crosses the RENDERED shape,
 * leaving interior dagre bend points untouched.
 */
export function clip_edge_endpoints(
	points: readonly Point[],
	src: { readonly x: number; readonly y: number; readonly shape: ClipShape },
	dst: { readonly x: number; readonly y: number; readonly shape: ClipShape },
): Point[] {
	const first = points.at(0);
	const last = points.at(-1);
	if (!first || !last) return [];
	const toward_first = points.at(1) ?? dst;
	const toward_last = points.length > 1 ? (points.at(-2) ?? src) : src;
	const clipped_first = clip_to_shape({ x: src.x, y: src.y }, src.shape, toward_first);
	const clipped_last = clip_to_shape({ x: dst.x, y: dst.y }, dst.shape, toward_last);
	return [clipped_first, ...points.slice(1, -1), clipped_last];
}
