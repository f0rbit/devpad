import { describe, expect, test } from "bun:test";
import { format_duration } from "./time-utils";

describe("format_duration", () => {
	test.each([
		[null, "—"],
		[undefined, "—"],
		[Number.NaN, "—"],
		[-1, "—"],
		[0, "0 ms"],
		[450, "450 ms"],
		[1500, "1.5 s"],
		[3000, "3 s"],
		[42_000, "42 s"],
		[600_000, "10 min"],
		[3_600_000, "1 h"],
		[5_400_000, "1 h 30 min"],
		[86_400_000, "1 d"],
		[100_800_000, "1 d 4 h"],
	])("%p → %p", (ms, expected) => {
		expect(format_duration(ms)).toBe(expected);
	});
});
