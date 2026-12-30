import { describe, expect, test } from "bun:test";
import { big500, homelab, make_link, make_task, mixed, type Shape, staging55 } from "./__fixtures__/shapes";
import { FRAME_MARGIN, opening_transform, READABLE_SCALE } from "./camera";
import { active_tasks, card_height, chip_rows, edge_facts, NO_EDGE_FACTS } from "./card";
import { best_window } from "./frame";
import { CANVAS_NODE_H, CANVAS_NODE_W, layout_graph } from "./layout";

/** Canvas viewports: the worst case asked for, then 1440px and 1000px windows 900px tall. */
const NARROW = { width: 1000, height: 530 };
const WIDE_WINDOW = { width: 998, height: 572 };
const SMALL_WINDOW = { width: 966, height: 572 };

const open = (shape: Shape, viewport = NARROW) => {
	const layout = layout_graph(shape.tasks, shape.links, undefined, viewport);
	const ranks = new Map(
		active_tasks(shape.tasks, edge_facts(shape.tasks, shape.links, {})).map((task, rank) => [task.id, rank]),
	);
	const cards = layout.nodes.map((node) => {
		const h = node.h ?? CANVAS_NODE_H;
		const rank = ranks.get(node.task.id);
		return { id: node.task.id, x: node.x - CANVAS_NODE_W / 2, y: node.y - h / 2, w: CANVAS_NODE_W, h, rank };
	});
	const t = opening_transform(layout.bounds, cards, viewport, FRAME_MARGIN);
	const shown = cards.filter(
		(c) =>
			c.x * t.scale + t.x >= 0 &&
			(c.x + c.w) * t.scale + t.x <= viewport.width &&
			c.y * t.scale + t.y >= 0 &&
			(c.y + c.h) * t.scale + t.y <= viewport.height,
	);
	return { layout, cards, shown, scale: t.scale };
};

const overlapping = (cards: ReturnType<typeof open>["cards"]): string[] =>
	cards.flatMap((a, i) =>
		cards
			.slice(i + 1)
			.filter((b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h)
			.map((b) => `${a.id}/${b.id}`),
	);

describe("homelab: 15 unlinked tasks", () => {
	test.each([NARROW, WIDE_WINDOW, SMALL_WINDOW])("opens with all 15 whole and readable at $width x $height", (v) => {
		const { shown, scale } = open(homelab(), v);

		expect(shown).toHaveLength(15);
		expect(scale).toBeGreaterThanOrEqual(0.9);
	});

	test("every card is the same height", () => {
		const { cards } = open(homelab());

		expect([...new Set(cards.map((c) => c.h))]).toEqual([85]);
	});

	test("the same tasks always land in the same places", () => {
		const shape = homelab();
		const reversed = { ...shape, tasks: shape.tasks.toReversed() };
		const places = (s: Shape) =>
			open(s)
				.cards.map((c) => `${c.id}:${String(c.x)},${String(c.y)}`)
				.toSorted();

		expect(places(reversed)).toEqual(places(shape));
	});
});

describe("opening frames", () => {
	// Before this sizing and framing: homelab 9, mixed 4, staging55 2, big500 1.
	test.each([
		{ name: "mixed", shape: mixed, narrow: 16, wide: 20 },
		{ name: "staging55", shape: staging55, narrow: 9, wide: 11 },
		{ name: "big500", shape: big500, narrow: 17, wide: 17 },
	])("$name shows at least $narrow cards, with active work, without overlaps", ({ shape, narrow, wide }) => {
		const small = open(shape(), NARROW);
		const large = open(shape(), WIDE_WINDOW);

		expect(small.shown.length).toBeGreaterThanOrEqual(narrow);
		expect(large.shown.length).toBeGreaterThanOrEqual(wide);
		expect(small.scale).toBe(READABLE_SCALE);
		expect(small.shown.some((c) => c.rank !== undefined)).toBe(true);
		expect(overlapping(small.cards)).toEqual([]);
		expect(overlapping(large.cards)).toEqual([]);
	});

	test("a small connected part gets the free grid beside it", () => {
		const { layout } = open(mixed());
		const connected = layout.nodes.filter((n) => !layout.isolates?.has(n.task.id));

		expect(layout.grid?.x).toBeGreaterThan(Math.max(...connected.map((n) => n.x + CANVAS_NODE_W / 2)));
	});
});

const card = (x: number, rank?: number) => ({ x, y: 0, w: 10, h: 10, rank });

describe("best_window", () => {
	test("keeps active work in view even when another window holds more", () => {
		const cards = [card(0, 0), card(100), card(115), card(130)];

		expect(best_window(cards, { w: 40, h: 20 }).map((c) => c.x)).toEqual([0]);
	});

	test("otherwise takes the most cards", () => {
		const cards = [card(0), card(100), card(115), card(130)];

		expect(best_window(cards, { w: 40, h: 20 }).map((c) => c.x)).toEqual([100, 115, 130]);
	});
});

const chain = (progress: "UNSTARTED" | "COMPLETED") => [make_task("a", { progress }), make_task("b")];

describe("ready", () => {
	test("is only said once a task's blockers are all done", () => {
		const links = [make_link("a", "b")];

		expect(edge_facts(chain("UNSTARTED"), links, {}).get("b")).toMatchObject({ blocked: true, ready: false });
		expect(edge_facts(chain("COMPLETED"), links, {}).get("b")).toMatchObject({ blocked: false, ready: true });
	});

	test("is not said for a task that never had a blocker", () => {
		expect(edge_facts(chain("UNSTARTED"), [], {}).get("b")).toMatchObject({ ready: false, actionable: true });
	});
});

const height = (overrides: Parameters<typeof make_task>[1], waits_upstream = false) =>
	card_height(make_task("t", overrides), { unlinked: true, facts: NO_EDGE_FACTS, waits_upstream });

describe("card_height", () => {
	test("never depends on how long the title is", () => {
		expect(height({ title: "x" })).toBe(height({ title: "A title long enough to wrap, or WWWWWWWW".repeat(3) }));
	});

	test("grows with a kind line, further chip rows and a cross-repo line", () => {
		expect(height({})).toBe(85);
		expect(height({ kind: "phase" })).toBe(85 + 18);
		expect(height({ priority: "HIGH", end_time: "2026-02-01T00:00:00.000Z" })).toBe(85 + 24);
		expect(height({}, true)).toBe(85 + 24 + 31);
	});
});

describe("chip_rows", () => {
	const facts = { blocked: true, ready: false, actionable: false };

	test("keeps the edge chip beside the status unless a priority chip is there", () => {
		const context = { facts, waits_upstream: false };

		expect(chip_rows(make_task("t"), context)).toEqual([["status", "edge", "icons"]]);
		expect(chip_rows(make_task("t", { priority: "HIGH" }), context)).toEqual([
			["status", "priority", "icons"],
			["edge"],
		]);
	});

	test("holds no empty row on a card that may later wait on a review", () => {
		const context = { facts: NO_EDGE_FACTS, waits_upstream: false };

		expect(chip_rows(make_task("t", { priority: "HIGH", stage: "review" }), context)).toEqual([
			["status", "priority", "icons"],
		]);
	});
});
