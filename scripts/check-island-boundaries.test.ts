import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { check_islands, collect_islands, violations_for_islands } from "./check-island-boundaries";

const fixture = join(import.meta.dir, "check-island-boundaries/fixtures/app");

describe("check-island-boundaries", () => {
	const islands = collect_islands(fixture);
	const by_component = new Map(islands.map((island) => [island.component, island]));

	test("finds every client:* island in the fixture", () => {
		expect(islands.length).toBe(3);
		expect([...by_component.keys()].toSorted()).toEqual(["Button", "Unwrapped", "Wrapped"]);
	});

	test("resolves local targets and marks external sources as skipped", () => {
		const wrapped = by_component.get("Wrapped");
		const unwrapped = by_component.get("Unwrapped");
		const button = by_component.get("Button");
		expect(wrapped?.external).toBe(false);
		expect(wrapped?.resolved?.endsWith("wrapped-island.tsx")).toBe(true);
		expect(unwrapped?.external).toBe(false);
		expect(unwrapped?.resolved?.endsWith("unwrapped-island.tsx")).toBe(true);
		expect(button?.external).toBe(true);
		expect(button?.resolved).toBeNull();
	});

	test("fails exactly the island whose file lacks IslandBoundary", () => {
		const violations = violations_for_islands(islands);
		expect(violations.map((violation) => violation.component)).toEqual(["Unwrapped"]);
		expect(violations.map((violation) => violation.reason)).toEqual(["does not import+render <IslandBoundary>"]);
	});

	test("passes when only wrapped islands + external primitives are present", () => {
		const clean = islands.filter((island) => island.component !== "Unwrapped");
		expect(violations_for_islands(clean)).toEqual([]);
		expect(check_islands(fixture).length).toBe(1);
	});
});
