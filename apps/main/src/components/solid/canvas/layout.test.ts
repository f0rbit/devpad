import type { Task, TaskLink } from "@devpad/schema";
import { mixed, staging55 } from "./__fixtures__/shapes";
import { describe, expect, test } from "bun:test";
import staging_graph from "../../../../../../tests/e2e/fixtures/staging-devpad-graph.json" with { type: "json" };
import {
	apply_view_overrides,
	CANVAS_NODE_H,
	CANVAS_NODE_W,
	clip_edge_endpoints,
	EMPTY_LAYOUT,
	layout_graph,
	node_size_for,
	shape_for,
} from "./layout";

const make_task = (id: string, overrides: Partial<Task> = {}): Task => {
	const task: Task = {
		id,
		title: id,
		kind: "task",
		progress: "UNSTARTED",
		visibility: "PRIVATE",
		priority: "LOW",
		completion_policy: "manual",
		project_id: "project-1",
		owner_id: "owner-1",
		created_at: "2026-01-01T00:00:00.000Z",
		updated_at: "2026-01-01T00:00:00.000Z",
		goal_id: null,
		description: null,
		start_time: null,
		end_time: null,
		summary: null,
		codebase_task_id: null,
		parent_id: null,
		rank: "",
		rev: 0,
		completed_via: null,
		claimed_by: null,
		claimed_at: null,
		stage: null,
		created_by: "user",
		modified_by: "user",
		protected: false,
		deleted: false,
		...overrides,
	};
	return task;
};

const make_link = (src_id: string, dst_id: string | null, kind: TaskLink["kind"] = "blocks"): TaskLink => {
	const link: TaskLink = {
		id: `${src_id}->${String(dst_id)}`,
		src_id,
		dst_id,
		kind,
		ref: null,
		note: null,
		created_at: "2026-01-01T00:00:00.000Z",
		updated_at: "2026-01-01T00:00:00.000Z",
		created_by: "user",
		modified_by: "user",
		protected: false,
		deleted: false,
	};
	return link;
};

describe("layout_graph", () => {
	test("empty input returns EMPTY_LAYOUT", () => {
		expect(layout_graph([], [])).toBe(EMPTY_LAYOUT);
	});

	test("positions every task and keeps every valid edge", () => {
		const tasks = [make_task("a"), make_task("b"), make_task("c")];
		const links = [make_link("a", "b"), make_link("b", "c", "relates_to")];

		const layout = layout_graph(tasks, links);

		expect(layout.nodes).toHaveLength(3);
		expect(layout.edges).toHaveLength(2);
		expect(new Set(layout.nodes.map((n) => n.task.id))).toEqual(new Set(["a", "b", "c"]));
	});

	test("culls edges pointing at dangling/foreign task ids", () => {
		const tasks = [make_task("a"), make_task("b")];
		const links = [make_link("a", "b"), make_link("a", "missing"), make_link("a", null)];

		const layout = layout_graph(tasks, links);

		expect(layout.edges).toHaveLength(1);
		expect(layout.edges[0]?.id).toBe(links[0]?.id);
	});

	test("is deterministic for the same input (never force-directed jitter)", () => {
		const tasks = [make_task("a"), make_task("b"), make_task("c"), make_task("d")];
		const links = [make_link("a", "b"), make_link("b", "c"), make_link("a", "d")];

		const first = layout_graph(tasks, links);
		const second = layout_graph(tasks, links);

		expect(first.nodes.map((n) => ({ id: n.task.id, x: n.x, y: n.y }))).toEqual(
			second.nodes.map((n) => ({ id: n.task.id, x: n.x, y: n.y })),
		);
	});

	test("adds a hierarchy edge for every in-project parent_id, ranking children after their parent", () => {
		const tasks = [
			make_task("goal"),
			make_task("milestone", { parent_id: "goal" }),
			make_task("task", { parent_id: "milestone" }),
		];

		const layout = layout_graph(tasks, []);

		const hierarchy_edges = layout.edges.filter((e) => e.kind === "hierarchy");
		expect(hierarchy_edges).toHaveLength(2);
		expect(hierarchy_edges.some((e) => e.src_id === "goal" && e.dst_id === "milestone")).toBe(true);
		expect(hierarchy_edges.some((e) => e.src_id === "milestone" && e.dst_id === "task")).toBe(true);

		const by_id = new Map(layout.nodes.map((n) => [n.task.id, n]));
		const goal_x = by_id.get("goal")?.x ?? 0;
		const milestone_x = by_id.get("milestone")?.x ?? 0;
		const task_x = by_id.get("task")?.x ?? 0;
		expect(milestone_x).toBeGreaterThan(goal_x);
		expect(task_x).toBeGreaterThan(milestone_x);
	});

	test("hierarchy edges never replace an overlapping task_link edge between the same pair", () => {
		const tasks = [make_task("parent"), make_task("child", { parent_id: "parent" })];
		const links = [make_link("parent", "child", "blocks")];

		const layout = layout_graph(tasks, links);

		expect(layout.edges).toHaveLength(2);
		expect(layout.edges.some((e) => e.kind === "hierarchy")).toBe(true);
		expect(layout.edges.some((e) => e.kind === "blocks")).toBe(true);
	});

	test("a parent_id pointing outside the loaded task set is never added as a hierarchy edge", () => {
		const tasks = [make_task("child", { parent_id: "outside-the-project" })];

		const layout = layout_graph(tasks, []);

		expect(layout.edges).toHaveLength(0);
	});

	test("bounds fully contain every node's card footprint", () => {
		const tasks = [make_task("a"), make_task("b"), make_task("c")];
		const links = [make_link("a", "b"), make_link("b", "c")];

		const { nodes, bounds } = layout_graph(tasks, links);

		for (const node of nodes) {
			const half = (node.h ?? CANVAS_NODE_H) / 2;
			expect(node.x - CANVAS_NODE_W / 2).toBeGreaterThanOrEqual(bounds.x);
			expect(node.x + CANVAS_NODE_W / 2).toBeLessThanOrEqual(bounds.x + bounds.w);
			expect(node.y - half).toBeGreaterThanOrEqual(bounds.y);
			expect(node.y + half).toBeLessThanOrEqual(bounds.y + bounds.h);
		}
	});
});

describe("apply_view_overrides", () => {
	test("a pinned task takes its pin position, not dagre's", () => {
		const tasks = [make_task("a"), make_task("b")];
		const layout = layout_graph(tasks, [make_link("a", "b")]);

		const overridden = apply_view_overrides(layout, undefined, { b: { x: 999, y: 888 } });

		const b = overridden.nodes.find((n) => n.task.id === "b");
		expect(b?.x).toBe(999);
		expect(b?.y).toBe(888);
		expect(overridden.programmaticIds.has("b")).toBe(false);
	});

	test("an agent-created task dagre already ranked via a hierarchy edge is marked programmatic but keeps dagre's position — dagre stays the layout", () => {
		const tasks = [make_task("parent"), make_task("child", { parent_id: "parent", created_by: "api" })];
		const layout = layout_graph(tasks, []);
		const raw_child = layout.nodes.find((n) => n.task.id === "child");

		const overridden = apply_view_overrides(layout);

		const child = overridden.nodes.find((n) => n.task.id === "child");
		expect(overridden.programmaticIds.has("child")).toBe(true);
		expect(child?.x).toBe(raw_child?.x);
		expect(child?.y).toBe(raw_child?.y);
	});

	test("an agent-created node with NO hierarchy edge to its resolved parent (structurally disconnected) falls back to beside-parent placement", () => {
		// Built directly rather than via layout_graph — this exercises the
		// defensive fallback for a node dagre never actually ranked against its
		// parent (no `hierarchy` edge in the layout), which layout_graph no
		// longer produces for any parent_id present in the same task set.
		const tasks = [make_task("parent"), make_task("child", { parent_id: "parent", created_by: "api" })];
		const layout = {
			nodes: [
				{ task: tasks[0], x: 0, y: 0 },
				{ task: tasks[1], x: 0, y: 0 },
			],
			edges: [],
			bounds: { x: 0, y: 0, w: 0, h: 0 },
			rankdir: "LR" as const,
		};

		const overridden = apply_view_overrides(layout);

		const parent = overridden.nodes.find((n) => n.task.id === "parent");
		const child = overridden.nodes.find((n) => n.task.id === "child");
		expect(overridden.programmaticIds.has("child")).toBe(true);
		expect(child?.x).toBeGreaterThan(parent?.x ?? 0);
	});

	test("pinning the parent drags an unpinned, structurally-disconnected agent-created child along with it", () => {
		const tasks = [make_task("parent"), make_task("child", { parent_id: "parent", created_by: "api" })];
		const layout = {
			nodes: [
				{ task: tasks[0], x: 0, y: 0 },
				{ task: tasks[1], x: 0, y: 0 },
			],
			edges: [],
			bounds: { x: 0, y: 0, w: 0, h: 0 },
			rankdir: "LR" as const,
		};

		const overridden = apply_view_overrides(layout, undefined, { parent: { x: 500, y: 500 } });

		const child = overridden.nodes.find((n) => n.task.id === "child");
		expect(child?.x).toBeGreaterThan(500);
		expect(child?.y).toBeGreaterThan(500);
	});

	test("a user-created task with no pin keeps its dagre position", () => {
		const tasks = [make_task("parent"), make_task("child", { parent_id: "parent", created_by: "user" })];
		const layout = layout_graph(tasks, []);

		const overridden = apply_view_overrides(layout);

		expect(overridden.programmaticIds.size).toBe(0);
	});

	test("pinning a node drops dagre's stale routed points for every edge touching it, straight to a 2-point route — other edges unchanged", () => {
		// A little chain (a -> b -> c) so pinning `b` touches two edges
		// (a->b, b->c) and leaves one (nothing else here, but the shape
		// generalizes) — dagre gives every edge multi-point routing by default
		// once nodes are far enough apart for a bend.
		const tasks = [make_task("a"), make_task("b"), make_task("c")];
		const links = [make_link("a", "b", "relates_to"), make_link("b", "c", "relates_to")];
		const layout = layout_graph(tasks, links);
		const unpinned = apply_view_overrides(layout);

		const pinned = apply_view_overrides(layout, undefined, { b: { x: 5000, y: -3000 } });
		const by_id = new Map(pinned.nodes.map((n) => [n.task.id, n]));
		const b = by_id.get("b");
		expect(b?.x).toBe(5000);
		expect(b?.y).toBe(-3000);

		for (const edge of pinned.edges) {
			const touches_b = edge.src_id === "b" || edge.dst_id === "b";
			if (!touches_b) {
				// An edge untouched by the pin keeps dagre's original route exactly.
				const original = unpinned.edges.find((e) => e.id === edge.id);
				expect(edge.points).toEqual(original?.points ?? []);
				continue;
			}

			expect(edge.points).toHaveLength(2);
			const src = by_id.get(edge.src_id);
			const dst = by_id.get(edge.dst_id);
			expect(src).toBeDefined();
			expect(dst).toBeDefined();
			if (!src || !dst) continue;

			const src_size = node_size_for(src.task.kind);
			const dst_size = node_size_for(dst.task.kind);
			const [first, ...rest] = clip_edge_endpoints(
				edge.points,
				{ x: src.x, y: src.y, shape: { kind: "box", width: src_size.width, height: src_size.height } },
				{ x: dst.x, y: dst.y, shape: { kind: "box", width: dst_size.width, height: dst_size.height } },
			);
			const last = rest.at(-1) ?? first;
			expect(first.x).toBeGreaterThanOrEqual(src.x - src_size.width / 2 - 0.5);
			expect(first.x).toBeLessThanOrEqual(src.x + src_size.width / 2 + 0.5);
			expect(first.y).toBeGreaterThanOrEqual(src.y - src_size.height / 2 - 0.5);
			expect(first.y).toBeLessThanOrEqual(src.y + src_size.height / 2 + 0.5);
			expect(last.x).toBeGreaterThanOrEqual(dst.x - dst_size.width / 2 - 0.5);
			expect(last.x).toBeLessThanOrEqual(dst.x + dst_size.width / 2 + 0.5);
			expect(last.y).toBeGreaterThanOrEqual(dst.y - dst_size.height / 2 - 0.5);
			expect(last.y).toBeLessThanOrEqual(dst.y + dst_size.height / 2 + 0.5);
		}

		// Sanity: the pre-pin routes differ from the centre-to-centre ones, so
		// the assertions above would fail on a route left stale.
		const centres = new Map(unpinned.nodes.map((n) => [n.task.id, { x: n.x, y: n.y }]));
		expect(unpinned.edges.every((e) => e.points[0]?.x !== centres.get(e.src_id)?.x)).toBe(true);
	});
});

/** `layout.ts`'s `nodesep`: the closest two connected cards may sit. */
const COMPONENT_MIN_GAP = 16;

/** Free-grid cards sit a grid gap apart. */
const GRID_GAP = 16;
const connected = <T extends { readonly task: Task }>(layout: {
	readonly nodes: readonly T[];
	readonly isolates?: ReadonlySet<string>;
}): T[] => layout.nodes.filter((n) => !layout.isolates?.has(n.task.id));

/**
 * Minimum edge-to-edge gap across every pair of node rects. For a pair
 * separated along only one axis, the gap is that axis' distance; for a
 * diagonal pair (separated on both axes) this takes the LARGER of the two
 * axis gaps as a permissive (not exact Euclidean) lower bound. A pair that
 * overlaps on BOTH axes produces a negative number on both, so the overall
 * minimum still correctly reports the overlap.
 */
function min_rect_gap(nodes: readonly { readonly x: number; readonly y: number; readonly h?: number }[]): number {
	const half_w = CANVAS_NODE_W / 2;
	const rects = nodes.map((n) => {
		const half_h = (n.h ?? CANVAS_NODE_H) / 2;
		return { x0: n.x - half_w, x1: n.x + half_w, y0: n.y - half_h, y1: n.y + half_h };
	});
	let min_gap = Number.POSITIVE_INFINITY;
	for (let i = 0; i < rects.length; i++) {
		for (let j = i + 1; j < rects.length; j++) {
			const a = rects[i];
			const b = rects[j];
			const x_gap = a.x0 >= b.x1 ? a.x0 - b.x1 : b.x0 >= a.x1 ? b.x0 - a.x1 : -1;
			const y_gap = a.y0 >= b.y1 ? a.y0 - b.y1 : b.y0 >= a.y1 ? b.y0 - a.y1 : -1;
			min_gap = Math.min(min_gap, Math.max(x_gap, y_gap));
		}
	}
	return min_gap;
}

/**
 * Regression coverage for the "map view collapses into a narrow vertical
 * strip, edges run through cards" bug: `apply_view_overrides`' agent-
 * placement fallback used to unconditionally reposition every
 * `created_by: "api"` task beside its parent, discarding dagre's own LR rank
 * for the 47/55 staging tasks that are agent-created — collapsing the whole
 * forest's horizontal spread into a handful of x columns while `layout.ts`'s
 * edges (routed for the ORIGINAL dagre positions) kept pointing at where
 * nodes used to be. This suite runs the real `layout_graph` +
 * `apply_view_overrides` pipeline against the exact fixture from Tom's
 * staging review.
 */
describe("layout_graph + apply_view_overrides on the staging fixture", () => {
	const tasks = staging_graph.tasks as unknown as Task[];
	const links = staging_graph.links as unknown as TaskLink[];
	const layout = apply_view_overrides(layout_graph(tasks, links));

	test("every edge's endpoints land within its src/dst node's rect, not off in stale dagre-routed space", () => {
		const by_id = new Map(layout.nodes.map((n) => [n.task.id, n]));
		for (const edge of layout.edges) {
			const src = by_id.get(edge.src_id);
			const dst = by_id.get(edge.dst_id);
			expect(src).toBeDefined();
			expect(dst).toBeDefined();
			if (!src || !dst) continue;

			const src_size = node_size_for(src.task.kind);
			const dst_size = node_size_for(dst.task.kind);
			const [first, ...rest] = clip_edge_endpoints(
				edge.points,
				{ x: src.x, y: src.y, shape: { kind: "box", width: src_size.width, height: src_size.height } },
				{ x: dst.x, y: dst.y, shape: { kind: "box", width: dst_size.width, height: dst_size.height } },
			);
			const last = rest.at(-1) ?? first;

			expect(first.x).toBeGreaterThanOrEqual(src.x - src_size.width / 2 - 0.5);
			expect(first.x).toBeLessThanOrEqual(src.x + src_size.width / 2 + 0.5);
			expect(first.y).toBeGreaterThanOrEqual(src.y - src_size.height / 2 - 0.5);
			expect(first.y).toBeLessThanOrEqual(src.y + src_size.height / 2 + 0.5);

			expect(last.x).toBeGreaterThanOrEqual(dst.x - dst_size.width / 2 - 0.5);
			expect(last.x).toBeLessThanOrEqual(dst.x + dst_size.width / 2 + 0.5);
			expect(last.y).toBeGreaterThanOrEqual(dst.y - dst_size.height / 2 - 0.5);
			expect(last.y).toBeLessThanOrEqual(dst.y + dst_size.height / 2 + 0.5);
		}
	});

	test("every pair of node rects (dagre's own reserved footprint) keeps at least the configured minimum gap — not just barely non-overlapping", () => {
		expect(min_rect_gap(connected(layout))).toBeGreaterThanOrEqual(COMPONENT_MIN_GAP);
		expect(min_rect_gap(layout.nodes)).toBeGreaterThanOrEqual(GRID_GAP);
	});

	test("the forest spreads across at least 3 distinct rank columns — not collapsed into a single narrow strip", () => {
		const distinct_x = new Set(layout.nodes.map((n) => Math.round(n.x / 10)));
		expect(distinct_x.size).toBeGreaterThanOrEqual(3);
	});
});

/**
 * Regression coverage for the "auto-orientation reflow produces a hairball"
 * bug (PR #152 review, coordinator-caught): the FIRST fix attempt
 * (`wrap_dense_ranks`) moved node positions AFTER dagre had already routed
 * edges against the original positions — exactly the class of bug #151 had
 * just fixed. The replacement (`layout_graph`'s `viewport` param picking
 * `LR`/`TB`) never reflows anything post-hoc: dagre runs ONCE per candidate
 * direction and owns both positions and edge routing for whichever wins, so
 * the SAME geometry invariants from the block above must hold for BOTH
 * orientations — this exercises them against the real staging fixture at
 * two viewports chosen to each pick a different `rankdir` (see the module
 * doc comment on `layout_graph`).
 *
 * The LR viewport below was widened/heightened from the old 1000x680 default
 * toolbar size for the wider spacing this fixes (`nodesep`/`ranksep` — see
 * `layout.ts`): the fixture's dense ~20-sibling rank now spreads far enough
 * that 1000x680 itself tips to `TB` (a near-square viewport genuinely does
 * fit that shape better once cards have real breathing room) — a portrait
 * viewport keeps demonstrating the SAME discrimination the mock's `LR`
 * default relies on for a typical desktop toolbar aspect.
 */
describe.each([
	{
		label: "LR (500x1400 — portrait, favours the fixture's naturally narrow/tall LR shape)",
		viewport: { width: 500, height: 1400 },
		want: "LR",
	},
	{
		label: "TB (1600x500 — wide/short, favours stacking ranks vertically)",
		viewport: { width: 1600, height: 500 },
		want: "TB",
	},
] as const)("layout_graph orientation-by-aspect on the staging fixture — $label", ({ viewport, want }) => {
	const tasks = staging_graph.tasks as unknown as Task[];
	const links = staging_graph.links as unknown as TaskLink[];
	const layout = apply_view_overrides(layout_graph(tasks, links, undefined, viewport));

	test(`picks rankdir "${want}" for this viewport`, () => {
		expect(layout.rankdir).toBe(want);
	});

	test("every edge's endpoints land within its src/dst node's rect", () => {
		const by_id = new Map(layout.nodes.map((n) => [n.task.id, n]));
		for (const edge of layout.edges) {
			const src = by_id.get(edge.src_id);
			const dst = by_id.get(edge.dst_id);
			expect(src).toBeDefined();
			expect(dst).toBeDefined();
			if (!src || !dst) continue;

			const src_size = node_size_for(src.task.kind);
			const dst_size = node_size_for(dst.task.kind);
			const [first, ...rest] = clip_edge_endpoints(
				edge.points,
				{ x: src.x, y: src.y, shape: { kind: "box", width: src_size.width, height: src_size.height } },
				{ x: dst.x, y: dst.y, shape: { kind: "box", width: dst_size.width, height: dst_size.height } },
			);
			const last = rest.at(-1) ?? first;

			expect(first.x).toBeGreaterThanOrEqual(src.x - src_size.width / 2 - 0.5);
			expect(first.x).toBeLessThanOrEqual(src.x + src_size.width / 2 + 0.5);
			expect(first.y).toBeGreaterThanOrEqual(src.y - src_size.height / 2 - 0.5);
			expect(first.y).toBeLessThanOrEqual(src.y + src_size.height / 2 + 0.5);

			expect(last.x).toBeGreaterThanOrEqual(dst.x - dst_size.width / 2 - 0.5);
			expect(last.x).toBeLessThanOrEqual(dst.x + dst_size.width / 2 + 0.5);
			expect(last.y).toBeGreaterThanOrEqual(dst.y - dst_size.height / 2 - 0.5);
			expect(last.y).toBeLessThanOrEqual(dst.y + dst_size.height / 2 + 0.5);
		}
	});

	test("every pair of node rects keeps at least the configured minimum gap", () => {
		expect(min_rect_gap(connected(layout))).toBeGreaterThanOrEqual(COMPONENT_MIN_GAP);
		expect(min_rect_gap(layout.nodes)).toBeGreaterThanOrEqual(GRID_GAP);
	});

	/**
	 * Letterboxing on the non-binding axis is ACCEPTED (coordinator directive
	 * following the `wrap_dense_ranks` revert) — a graph with one very dense
	 * rank can't fill both viewport axes without either distorting the fit or
	 * reflowing positions post-layout (the very bug this replaces). Only the
	 * BINDING dimension (whichever axis the uniform-scale fit actually
	 * saturates — the larger of the two fill fractions below) needs to clear
	 * 80%; the other axis is allowed slack.
	 */
	test("the fit-to-forest scale fills at least 80% of the viewport's binding dimension", () => {
		const fit_margin = 40;
		const fit_top_inset_px = 64; // matches canvas-surface.tsx's CANVAS_TOOLBAR_INSET_PX
		const usable_w = viewport.width - fit_margin * 2;
		const usable_h = viewport.height - fit_margin * 2 - fit_top_inset_px;
		const scale = Math.min(usable_w / layout.bounds.w, usable_h / layout.bounds.h);
		const width_fill = (layout.bounds.w * scale) / usable_w;
		const height_fill = (layout.bounds.h * scale) / usable_h;

		expect(Math.max(width_fill, height_fill)).toBeGreaterThanOrEqual(0.8);
	});
});

/**
 * Regression coverage for "the circles look distorted, and the lines don't
 * reach" (Tom's staging screenshots): `shape_for` derives the ACTUAL rendered
 * shape at the current level/scale so `clip_edge_endpoints` clips to what's
 * really on screen, not the static layout box.
 */
describe("shape_for + clip_edge_endpoints against the rendered shape", () => {
	test("a non-fold task's map-tier shape is always a circle, at any camera scale — never an ellipse", () => {
		const task = make_task("a");
		for (const canvas_scale of [0.02, 0.1, 0.5, 1, 2]) {
			const shape = shape_for(task, "map", canvas_scale);
			expect(shape.kind).toBe("circle");
		}
	});

	test("a fold task's map-tier shape stays a box (pill), not a circle", () => {
		const task = make_task("g", { kind: "goal" });
		const shape = shape_for(task, "map", 0.3);
		expect(shape.kind).toBe("box");
	});

	test("every non-map level renders the full card box, regardless of kind", () => {
		for (const level of ["neighborhood", "node", "detail"] as const) {
			const task_shape = shape_for(make_task("a"), level, 1);
			const fold_shape = shape_for(make_task("g", { kind: "goal" }), level, 1);
			expect(task_shape).toEqual({ kind: "box", width: CANVAS_NODE_W, height: CANVAS_NODE_H });
			expect(fold_shape).toEqual({ kind: "box", width: CANVAS_NODE_W, height: CANVAS_NODE_H });
		}
	});

	test("at map scale, a hierarchy edge's endpoint lands within `radius + 1px` of the dot's center", () => {
		const parent = make_task("parent");
		const child = make_task("child", { parent_id: "parent" });
		const layout = layout_graph([parent, child], []);
		const by_id = new Map(layout.nodes.map((n) => [n.task.id, n]));
		const src = by_id.get("parent");
		const dst = by_id.get("child");
		expect(src).toBeDefined();
		expect(dst).toBeDefined();
		if (!src || !dst) return;

		const canvas_scale = 0.2;
		const src_shape = shape_for(src.task, "map", canvas_scale);
		const dst_shape = shape_for(dst.task, "map", canvas_scale);
		expect(src_shape.kind).toBe("circle");
		expect(dst_shape.kind).toBe("circle");
		if (src_shape.kind !== "circle" || dst_shape.kind !== "circle") return;

		const edge = layout.edges.find((e) => e.kind === "hierarchy");
		expect(edge).toBeDefined();
		if (!edge) return;

		const [first, ...rest] = clip_edge_endpoints(
			edge.points,
			{ x: src.x, y: src.y, shape: src_shape },
			{ x: dst.x, y: dst.y, shape: dst_shape },
		);
		const last = rest.at(-1) ?? first;

		expect(Math.hypot(first.x - src.x, first.y - src.y)).toBeLessThanOrEqual(src_shape.radius + 1);
		expect(Math.hypot(last.x - dst.x, last.y - dst.y)).toBeLessThanOrEqual(dst_shape.radius + 1);
	});

	test("at node scale, the same edge's endpoints land within the card rect's border", () => {
		const parent = make_task("parent");
		const child = make_task("child", { parent_id: "parent" });
		const layout = layout_graph([parent, child], []);
		const by_id = new Map(layout.nodes.map((n) => [n.task.id, n]));
		const src = by_id.get("parent");
		const dst = by_id.get("child");
		expect(src).toBeDefined();
		expect(dst).toBeDefined();
		if (!src || !dst) return;

		const src_shape = shape_for(src.task, "node", 1);
		const dst_shape = shape_for(dst.task, "node", 1);
		expect(src_shape).toEqual({ kind: "box", width: CANVAS_NODE_W, height: CANVAS_NODE_H });

		const edge = layout.edges.find((e) => e.kind === "hierarchy");
		expect(edge).toBeDefined();
		if (!edge) return;

		const [first, ...rest] = clip_edge_endpoints(
			edge.points,
			{ x: src.x, y: src.y, shape: src_shape },
			{ x: dst.x, y: dst.y, shape: dst_shape },
		);
		const last = rest.at(-1) ?? first;

		expect(first.x).toBeGreaterThanOrEqual(src.x - CANVAS_NODE_W / 2 - 0.5);
		expect(first.x).toBeLessThanOrEqual(src.x + CANVAS_NODE_W / 2 + 0.5);
		expect(first.y).toBeGreaterThanOrEqual(src.y - CANVAS_NODE_H / 2 - 0.5);
		expect(first.y).toBeLessThanOrEqual(src.y + CANVAS_NODE_H / 2 + 0.5);
		expect(last.x).toBeGreaterThanOrEqual(dst.x - CANVAS_NODE_W / 2 - 0.5);
		expect(last.x).toBeLessThanOrEqual(dst.x + CANVAS_NODE_W / 2 + 0.5);
		expect(last.y).toBeGreaterThanOrEqual(dst.y - CANVAS_NODE_H / 2 - 0.5);
		expect(last.y).toBeLessThanOrEqual(dst.y + CANVAS_NODE_H / 2 + 0.5);
	});
});

type Routed = ReturnType<typeof layout_graph>;

const bezier = (a: number, b: number, c: number, d: number, t: number) =>
	(1 - t) ** 3 * a + 3 * (1 - t) ** 2 * t * b + 3 * (1 - t) * t ** 2 * c + t ** 3 * d;

/** Points along one segment as `canvas-surface.tsx` draws it (`curveBumpX`/`Y`). */
const segment_points = (start: { x: number; y: number }, end: { x: number; y: number }, lr: boolean) => {
	const mid = lr ? (start.x + end.x) / 2 : (start.y + end.y) / 2;
	return Array.from({ length: 41 }, (_, step) => ({
		x: bezier(start.x, lr ? mid : start.x, lr ? mid : end.x, end.x, step / 40),
		y: bezier(start.y, lr ? start.y : mid, lr ? end.y : mid, end.y, step / 40),
	}));
};

const inside_card = (node: Routed["nodes"][number], point: { x: number; y: number }) =>
	Math.abs(point.x - node.x) < CANVAS_NODE_W / 2 - 3 && Math.abs(point.y - node.y) < (node.h ?? CANVAS_NODE_H) / 2 - 3;

const runs_under_a_card = (layout: Routed, edge: Routed["edges"][number]): boolean => {
	const others = layout.nodes.filter((n) => n.task.id !== edge.src_id && n.task.id !== edge.dst_id);
	const path = edge.points
		.slice(1)
		.flatMap((end, i) => segment_points(edge.points[i] ?? end, end, layout.rankdir !== "TB"));
	return path.some((point) => others.some((node) => inside_card(node, point)));
};

describe("edge routes", () => {
	test.each([
		{ name: "mixed", shape: mixed },
		{ name: "staging55", shape: staging55 },
	])("never run under another card: $name", ({ shape }) => {
		const { tasks, links } = shape();
		const layout = layout_graph(tasks, links, undefined, { width: 998, height: 572 });

		expect(layout.edges.filter((edge) => runs_under_a_card(layout, edge)).map((edge) => edge.id)).toEqual([]);
	});
});
