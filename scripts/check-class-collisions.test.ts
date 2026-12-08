import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	check_collisions,
	classes_in_css,
	classes_in_selector,
	collision_findings,
	read_baseline,
	selectors_of,
	without_negations,
} from "./check-class-collisions";

const LIBRARY_CSS = `@layer components { .card { padding: 1rem; } .timeline-item:hover .timeline-dot { color: red; } .stat-value, .stat-label { } }
@layer utilities { .stack { display: flex; } @media (min-width: 40rem) { .grid-3 { display: grid; } } }`;
const LIBRARY = classes_in_css(LIBRARY_CSS);

const file = (path: string, content: string) => ({ path, content });

describe("check-class-collisions parsing", () => {
	test("reads library classes from layered, nested and grouped selectors", () => {
		expect([...LIBRARY].toSorted()).toEqual([
			"card",
			"grid-3",
			"stack",
			"stat-label",
			"stat-value",
			"timeline-dot",
			"timeline-item",
		]);
	});

	test("selectors skip at-rule preludes, declarations and comments", () => {
		expect(
			selectors_of("@media (width > 0.5em) { .a { opacity: .5; &:hover .b { x: y; } } } @keyframes k { 50% { } }"),
		).toEqual([".a", "&:hover .b", "50%"]);
		expect([...classes_in_css("/* .card { } */ .x[data-y='.card'] { }")]).toEqual(["x"]);
	});
});

describe("check-class-collisions negations", () => {
	test("a class only inside :not(…) is not a restyle", () => {
		expect(classes_in_selector("button:not(.btn)")).toEqual([]);
		expect(classes_in_selector("button:not(.btn):hover")).toEqual([]);
		expect(classes_in_selector(".row:not(.card, :is(.stack)) .grid-3")).toEqual(["row", "grid-3"]);
		expect(without_negations("a:not(:is(.x, .y)).z:not(.w)")).toEqual("a.z");
	});

	test("a class outside the negation still counts", () => {
		expect(classes_in_selector(".card:not(.card-flat)")).toEqual(["card"]);
		expect(
			collision_findings(
				[file("packages/core/src/ui/styles/globals.css", "button:not(.card) { } .x:not(.y) .stack { }")],
				LIBRARY,
			),
		).toEqual(["packages/core/src/ui/styles/globals.css:.stack"]);
	});
});

describe("check-class-collisions detection + ratchet", () => {
	const files = [
		file("apps/main/src/main.css", ".project-card { } .timeline .card { } .stat-value { }"),
		file("apps/media/src/pages/a.astro", `<div class="stack"></div><style>.feed .stack { gap: 0; } .mine { }</style>`),
		file("apps/blog/src/b.astro", `<div class="card"></div>`),
	];

	test("flags app selectors containing a library class (css files and astro <style> only, markup ignored)", () => {
		expect(collision_findings(files, LIBRARY)).toEqual([
			"apps/main/src/main.css:.card",
			"apps/main/src/main.css:.stat-value",
			"apps/media/src/pages/a.astro:.stack",
		]);
	});

	test("baselined collisions pass; a new one fails; a stale entry fails", () => {
		const baseline = collision_findings(files, LIBRARY);
		expect(check_collisions(files, LIBRARY, baseline)).toEqual({ added: [], stale: [] });
		const added = [...files, file("packages/core/src/ui/styles/globals.css", ".tree .grid-3 { }")];
		expect(check_collisions(added, LIBRARY, baseline).added).toEqual([
			"packages/core/src/ui/styles/globals.css:.grid-3",
		]);
		expect(check_collisions(files.slice(1), LIBRARY, baseline).stale).toEqual([
			"apps/main/src/main.css:.card",
			"apps/main/src/main.css:.stat-value",
		]);
	});
});

describe("check-class-collisions baseline file", () => {
	test("a missing baseline means nothing is tolerated", () => {
		const dir = mkdtempSync(join(tmpdir(), "class-collisions-"));
		expect(read_baseline(join(dir, "absent.json"))).toEqual([]);
		const present = join(dir, "present.json");
		writeFileSync(present, JSON.stringify(["apps/main/src/main.css:.card"]));
		expect(read_baseline(present)).toEqual(["apps/main/src/main.css:.card"]);
	});
});
