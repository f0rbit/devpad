import type { Task, TaskLink } from "@devpad/schema";
import { describe, expect, test } from "bun:test";
import { create_camera, FRAME_MARGIN, FRAME_TOP_INSET, opening_transform, READABLE_SCALE } from "./camera";
import { build_synthetic_graph } from "./__fixtures__/synthetic-graph";
import { apply_view_overrides, CANVAS_NODE_H, CANVAS_NODE_W, CLINE_H, layout_graph, type LaidOutNode } from "./layout";
import { partition_graph, stable_order } from "./pack";

const make_task = (id: string, overrides: Partial<Task> = {}): Task => ({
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
});

const make_link = (src_id: string, dst_id: string): TaskLink => ({
	id: `${src_id}->${dst_id}`,
	src_id,
	dst_id,
	kind: "blocks",
	ref: null,
	note: null,
	created_at: "2026-01-01T00:00:00.000Z",
	updated_at: "2026-01-01T00:00:00.000Z",
	created_by: "user",
	modified_by: "user",
	protected: false,
	deleted: false,
});

const many = (count: number, prefix = "t"): Task[] =>
	Array.from({ length: count }, (_, i) => make_task(`${prefix}${String(i).padStart(3, "0")}`));

const VIEWPORT = { width: 1200, height: 700 };

const overlapping = (nodes: readonly LaidOutNode[]): string[] =>
	nodes.flatMap((a, i) =>
		nodes
			.slice(i + 1)
			.filter(
				(b) =>
					Math.abs(a.x - b.x) < CANVAS_NODE_W &&
					Math.abs(a.y - b.y) < ((a.h ?? CANVAS_NODE_H) + (b.h ?? CANVAS_NODE_H)) / 2,
			)
			.map((b) => `${a.task.id}/${b.task.id}`),
	);

const distinct = (values: readonly number[]): number => new Set(values.map(Math.round)).size;

const opening = (nodes: ReturnType<typeof layout_graph>, viewport = VIEWPORT) =>
	opening_transform(nodes.bounds, [], viewport, FRAME_MARGIN, FRAME_TOP_INSET);

describe("unlinked tasks", () => {
	test("15 isolates form a multi-column grid that opens readable with everything on screen", () => {
		const layout = layout_graph(many(15), [], undefined, VIEWPORT);
		const t = opening(layout);

		expect(distinct(layout.nodes.map((n) => n.x))).toBeGreaterThanOrEqual(4);
		expect(overlapping(layout.nodes)).toEqual([]);
		expect(layout.unlinked?.count).toBe(15);
		expect(t.scale).toBeGreaterThanOrEqual(READABLE_SCALE);
		for (const node of layout.nodes) {
			expect(node.x * t.scale + t.x - (CANVAS_NODE_W * t.scale) / 2).toBeGreaterThanOrEqual(0);
			expect(node.x * t.scale + t.x + (CANVAS_NODE_W * t.scale) / 2).toBeLessThanOrEqual(VIEWPORT.width);
			expect(node.y * t.scale + t.y + ((node.h ?? 0) * t.scale) / 2).toBeLessThanOrEqual(VIEWPORT.height);
		}
	});

	test("too many to fit: columns fill the width and only the height overflows", () => {
		const layout = layout_graph(many(200), [], undefined, VIEWPORT);

		expect(opening(layout).scale).toBe(1);
		expect(layout.bounds.w).toBeLessThanOrEqual(VIEWPORT.width - FRAME_MARGIN * 2);
		expect(layout.bounds.h).toBeGreaterThan(VIEWPORT.height);
	});

	test("in progress comes first, completed last, then priority, then due date", () => {
		const tasks = [
			make_task("done", { progress: "COMPLETED", priority: "HIGH" }),
			make_task("low"),
			make_task("later", { priority: "HIGH", end_time: "2026-05-01T00:00:00.000Z" }),
			make_task("soon", { priority: "HIGH", end_time: "2026-02-01T00:00:00.000Z" }),
			make_task("doing", { progress: "IN_PROGRESS" }),
		];

		expect(stable_order([], tasks)).toEqual(["doing", "soon", "later", "low", "done"]);
	});

	test("a status change keeps every card where it was; a new task is appended", () => {
		const tasks = many(6);
		const order = stable_order([], tasks);
		const before = layout_graph(tasks, [], undefined, VIEWPORT, { order });
		const changed = [
			...tasks.map((t) => (t.id === "t004" ? { ...t, progress: "IN_PROGRESS" as const } : t)),
			make_task("new", { priority: "HIGH" }),
		];
		const next_order = stable_order(order, changed);
		const after = layout_graph(changed, [], undefined, VIEWPORT, { order: next_order });

		expect(next_order).toEqual([...order, "new"]);
		for (const node of before.nodes) {
			const moved = after.nodes.find((n) => n.task.id === node.task.id);
			expect({ x: moved?.x, y: moved?.y }).toEqual({ x: node.x, y: node.y });
		}
	});

	test("a card with extra lines reserves them, and the next row starts below it", () => {
		const layout = layout_graph(many(12), [], undefined, VIEWPORT, {
			extra_height: new Map([["t001", CLINE_H]]),
		});

		expect(layout.nodes.find((n) => n.task.id === "t001")?.h).toBe(CANVAS_NODE_H + CLINE_H);
		expect(overlapping(layout.nodes)).toEqual([]);
	});

	test("a pinned card stays put; only the card under it moves", () => {
		const layout = layout_graph(many(9), [], undefined, VIEWPORT);
		const target = layout.nodes[1];
		const pinned = apply_view_overrides(layout, undefined, { t007: { x: target.x + 10, y: target.y + 10 } });

		expect(overlapping(pinned.nodes)).toEqual([]);
		for (const node of layout.nodes) {
			const now = pinned.nodes.find((n) => n.task.id === node.task.id);
			if (node.task.id === "t007") expect(now?.x).toBe(target.x + 10);
			else if (node.task.id === target.task.id) expect(now?.y).toBeGreaterThan(node.y);
			else expect({ x: now?.x, y: now?.y }).toEqual({ x: node.x, y: node.y });
		}
	});
});

describe("mixed graphs", () => {
	const tasks = [make_task("parent"), make_task("child", { parent_id: "parent" }), ...many(8)];

	test("components and the free grid never overlap", () => {
		const layout = layout_graph(tasks, [make_link("t000", "t001")], undefined, VIEWPORT);

		expect(layout.components?.length).toBe(2);
		expect(layout.isolates?.size).toBe(6);
		expect(overlapping(layout.nodes)).toEqual([]);
	});

	test("one link among 100 tasks: a pair plus a 98-card grid", () => {
		const all = many(100);
		const layout = layout_graph(all, [make_link("t010", "t020")], undefined, VIEWPORT);
		const linked = layout.nodes.filter((n) => !layout.isolates?.has(n.task.id));
		const free = layout.nodes.filter((n) => layout.isolates?.has(n.task.id));

		expect(linked.map((n) => n.task.id).toSorted()).toEqual(["t010", "t020"]);
		expect(distinct(free.map((n) => n.x))).toBeGreaterThanOrEqual(4);
		expect(Math.max(...linked.map((n) => n.y))).toBeLessThan(Math.min(...free.map((n) => n.y)));
		expect(overlapping(layout.nodes)).toEqual([]);
	});

	test("translating a component keeps its edge paths attached to its cards", () => {
		const links = [make_link("t000", "t001"), make_link("t002", "t003"), make_link("t003", "t004")];
		const layout = layout_graph(many(6), links, undefined, VIEWPORT);
		const by_id = new Map(layout.nodes.map((n) => [n.task.id, n]));

		expect(layout.edges).toHaveLength(3);
		for (const edge of layout.edges) {
			const ends = [
				[edge.points.at(0), by_id.get(edge.src_id)],
				[edge.points.at(-1), by_id.get(edge.dst_id)],
			] as const;
			for (const [point, node] of ends) {
				expect(Math.abs((point?.x ?? 0) - (node?.x ?? 0))).toBeLessThanOrEqual(CANVAS_NODE_W / 2 + 1);
				expect(Math.abs((point?.y ?? 0) - (node?.y ?? 0))).toBeLessThanOrEqual(CANVAS_NODE_H / 2 + 1);
			}
		}
	});

	test("parents, children and in-project links connect; dangling references do not", () => {
		const parts = partition_graph(
			[make_task("a"), make_task("b", { parent_id: "a" }), make_task("c", { parent_id: "gone" })],
			[make_link("c", "elsewhere")],
		);

		expect(parts.components.map((c) => c.map((t) => t.id))).toEqual([["a", "b"]]);
		expect(parts.isolates.map((t) => t.id)).toEqual(["c"]);
	});

	test("500 tasks lay out within the time bound", () => {
		const graph = build_synthetic_graph(500);
		const started = performance.now();
		layout_graph(graph.tasks, graph.links, undefined, VIEWPORT);

		expect(performance.now() - started).toBeLessThan(5000);
	});
});

const card = (x: number, y: number) => ({ x, y, w: CANVAS_NODE_W, h: CANVAS_NODE_H });

describe("opening camera", () => {
	const big = { x: 0, y: 0, w: 6000, h: 4000 };
	test("content that fits opens whole, never above full size", () => {
		const t = opening_transform({ x: 0, y: 0, w: 500, h: 300 }, [], VIEWPORT, FRAME_MARGIN, FRAME_TOP_INSET);

		expect(t.scale).toBe(1);
		expect(t.x + 250).toBeCloseTo(600, 6);
	});

	test("a large graph opens at full size on the active card", () => {
		const t = opening_transform(big, [card(3000, 2000)], VIEWPORT, FRAME_MARGIN, FRAME_TOP_INSET);

		expect(t.scale).toBe(1);
		expect(3120 + t.x).toBeCloseTo(600, 6);
		expect(2068 + t.y).toBeGreaterThan(0);
		expect(2068 + t.y).toBeLessThan(VIEWPORT.height);
	});

	test("with nothing active it opens on the top-left", () => {
		const t = opening_transform(big, [], VIEWPORT, FRAME_MARGIN, FRAME_TOP_INSET);

		expect(t).toEqual({ x: FRAME_MARGIN, y: FRAME_MARGIN + FRAME_TOP_INSET, scale: 1 });
	});

	test("a resize re-frames until the user navigates, then leaves the view alone", () => {
		const camera = create_camera({ animation_ms: 0, fit_margin: FRAME_MARGIN });
		camera.set_viewport(VIEWPORT);
		camera.set_active([card(3000, 2000)]);
		camera.set_content_bounds(big);
		camera.set_viewport({ width: 800, height: 700 });
		expect(3120 + camera.transform().x).toBeCloseTo(400, 6);

		camera.on_pointer_down({ clientX: 0, clientY: 0 });
		camera.on_pointer_move({ clientX: 40, clientY: 0 });
		camera.on_pointer_up();
		const moved = camera.transform();
		camera.set_viewport(VIEWPORT);
		expect(camera.transform()).toEqual(moved);

		camera.dispose();
	});

	test("fit shows the whole map; open returns to the active work at a readable scale", () => {
		const camera = create_camera({ animation_ms: 0, fit_margin: FRAME_MARGIN });
		camera.set_viewport(VIEWPORT);
		camera.set_active([card(3000, 2000)]);
		camera.set_content_bounds(big);

		camera.fit();
		expect(camera.level()).toBe("map");
		camera.open();
		expect(camera.level()).toBe("node");

		camera.dispose();
	});

	test("any readable scale draws full cards", () => {
		const camera = create_camera({ animation_ms: 0, initial_transform: { x: 0, y: 0, scale: READABLE_SCALE } });

		expect(camera.level()).toBe("node");
		camera.dispose();
	});
});
