import { describe, expect, test } from "bun:test";
import { format_date, format_date_time, format_duration } from "./time-utils";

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

describe("house date format", () => {
	test("lowercase month, 24-hour time", () => {
		const date = new Date(2026, 11, 7, 20, 43);
		expect(format_date(date)).toBe("7 dec 2026");
		expect(format_date_time(date)).toBe("7 dec 2026, 20:43");
		expect(format_date_time(new Date(2026, 0, 3, 9, 5))).toBe("3 jan 2026, 09:05");
	});
});
