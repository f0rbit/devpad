import { describe, expect, test } from "bun:test";
import { height_excess, is_run_dir, latest_link_for, runs_to_prune, too_tall } from "./runs";

const run = (minute: number): string => `2026-12-09T08-${String(minute).padStart(2, "0")}-00-000Z`;

describe("runs_to_prune", () => {
	test("keeps the newest N run dirs and ignores links and other files", () => {
		const names = [run(1), run(4), "latest", run(2), "latest-check", run(3), "notes.txt", run(5)];
		expect(runs_to_prune(names, 2, new Set())).toEqual([run(3), run(2), run(1)]);
	});

	test("never prunes a run a latest link points at", () => {
		const names = [run(1), run(2), run(3), run(4), run(5)];
		expect(runs_to_prune(names, 2, new Set([run(1)]))).toEqual([run(3), run(2)]);
	});

	test("keep 0 prunes every unprotected run", () => {
		expect(runs_to_prune([run(1), run(2)], 0, new Set([run(2)]))).toEqual([run(1)]);
	});

	test("run dir names are stamps only", () => {
		expect(is_run_dir(run(1))).toBe(true);
		expect(is_run_dir("latest")).toBe(false);
		expect(is_run_dir(`${run(1)}-old`)).toBe(false);
	});
});

describe("latest_link_for", () => {
	test("a check run never repoints latest", () => {
		expect(latest_link_for({ check: true, only: null })).toBe("latest-check");
		expect(latest_link_for({ check: true, only: ["main__*"] })).toBe("latest-check");
	});

	test("full and --only screenshot runs get their own links", () => {
		expect(latest_link_for({ check: false, only: null })).toBe("latest");
		expect(latest_link_for({ check: false, only: ["main__*"] })).toBe("latest-partial");
	});
});

describe("height_excess", () => {
	test("a page that ends at its content has no excess", () => {
		expect(height_excess({ scroll_height: 2000, content_bottom: 1990, viewport_height: 800 })).toBe(10);
	});

	test("a short page fills the viewport without excess", () => {
		expect(height_excess({ scroll_height: 800, content_bottom: 300, viewport_height: 800 })).toBe(0);
	});

	test("an invisible tall element (the MiniChart hidden table) is excess", () => {
		const excess = height_excess({ scroll_height: 5200, content_bottom: 1500, viewport_height: 800 });
		expect(excess).toBe(3700);
		expect(too_tall(excess)).toBe(true);
	});

	test("the limit is exclusive", () => {
		expect(too_tall(400)).toBe(false);
		expect(too_tall(401)).toBe(true);
	});
});
