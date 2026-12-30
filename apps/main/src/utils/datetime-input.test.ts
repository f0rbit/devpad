import { describe, expect, test } from "bun:test";
import { from_local_input, to_local_input } from "./datetime-input";

const local = new Date(2026, 2, 5, 14, 30);

describe("to_local_input", () => {
	test("renders a stored UTC timestamp as local wall clock", () => {
		expect(to_local_input(local.toISOString())).toBe("2026-03-05T14:30");
	});

	test("keeps an already local value", () => {
		expect(to_local_input("2026-03-05T14:30")).toBe("2026-03-05T14:30");
	});

	test("is blank for absent or unreadable values", () => {
		expect([null, "", "soon"].map(to_local_input)).toEqual(["", "", ""]);
	});
});

describe("from_local_input", () => {
	test("returns the original string when the field was not touched", () => {
		for (const original of ["2026-03-05T03:30:45.123Z", "2026-03-05", "soon", null]) {
			expect(from_local_input(to_local_input(original), original)).toBe(original);
		}
	});

	test("stores an edited value as ISO that reads back the same", () => {
		const saved = from_local_input("2026-03-05T14:30", null);
		expect(saved).toBe(local.toISOString());
		expect(to_local_input(saved)).toBe("2026-03-05T14:30");
	});

	test("clears to null", () => {
		expect(from_local_input("", local.toISOString())).toBeNull();
	});
});
