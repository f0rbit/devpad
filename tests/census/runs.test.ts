import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
	height_excess,
	is_run_dir,
	latest_link_for,
	MOBILE_MAX_SCROLL_WIDTH,
	overflow_problem,
	overflows,
	type PrimaryButton,
	primary_decisions,
	primary_problem,
	runs_to_prune,
	too_tall,
} from "./runs";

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

describe("overflow check (no allowlist)", () => {
	const page = { state: null, mobile: true, scroll_width: 392, overflow_culprit: { selector: "pre", right: 520 } };

	test("any mobile page wider than 391px fails, naming the culprit", () => {
		expect(overflows(page)).toBe(true);
		expect(overflow_problem(page, "main__docs__light__mobile.png (/docs)")).toBe(
			"main__docs__light__mobile.png (/docs): mobile scrollWidth 392 > 391 — widest: pre (right 520)",
		);
	});

	test("391px fits; desktop shots and state shots are exempt", () => {
		expect(overflow_problem({ ...page, scroll_width: MOBILE_MAX_SCROLL_WIDTH }, "x")).toBeNull();
		expect(overflow_problem({ ...page, mobile: false }, "x")).toBeNull();
		expect(overflow_problem({ ...page, state: "rollback-modal" }, "x")).toBeNull();
	});

	test("an overflow with no culprit still fails", () => {
		expect(overflow_problem({ ...page, overflow_culprit: null }, "x")).toBe("x: mobile scrollWidth 392 > 391");
	});

	test("the allowlist file is gone", () => {
		expect(existsSync(join(import.meta.dir, "overflow-allowlist.json"))).toBe(false);
	});
});

const primary = (label: string, view = "page", repeat_key: string | null = null): PrimaryButton => ({
	label,
	view,
	repeat_key,
});

describe("primary_problem", () => {
	test("one primary on the page passes", () => {
		expect(primary_problem([primary("save")], "x")).toBeNull();
		expect(primary_problem([], "x")).toBeNull();
	});

	test("two different primaries on the page fail and name both", () => {
		const problem = primary_problem([primary("projects →"), primary("go to projects →")], "main__index");
		expect(problem).toContain("main__index");
		expect(problem).toContain('"projects →", "go to projects →"');
	});

	test("an open modal is its own view: the page primary plus the modal's primary passes", () => {
		expect(primary_problem([primary("start run"), primary("roll back", "dialog dialog.modal")], "x")).toBeNull();
	});

	test("two primaries inside one modal still fail", () => {
		const problem = primary_problem(
			[primary("confirm", "dialog dialog.modal"), primary("also confirm", "dialog dialog.modal")],
			"x",
		);
		expect(problem).toContain("dialog dialog.modal");
	});

	test("a row action repeated down a list counts as one decision", () => {
		const rows = [
			primary("approve", "page", "list"),
			primary("approve", "page", "list"),
			primary("approve", "page", "list"),
		];
		expect(primary_decisions(rows).get("page")).toEqual(["approve"]);
		expect(primary_problem(rows, "x")).toBeNull();
	});

	test("a repeated row action next to a separate page primary fails", () => {
		const shots = [primary("new post"), primary("approve", "page", "list"), primary("approve", "page", "list")];
		expect(primary_problem(shots, "x")).toContain('"new post", "approve"');
	});

	test("two different repeated groups are two decisions", () => {
		const shots = [
			primary("approve", "page", "runs"),
			primary("approve", "page", "runs"),
			primary("grant", "page", "grants"),
		];
		expect(primary_decisions(shots).get("page")).toEqual(["approve", "grant"]);
		expect(primary_problem(shots, "x")).not.toBeNull();
	});
});
