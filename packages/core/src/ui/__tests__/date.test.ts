import { describe, expect, it } from "bun:test";
import { format_date, format_month, format_short_date } from "../date";

describe("house dates", () => {
	it("formats the full date lowercase", () => {
		expect(format_date(new Date(2026, 8, 9))).toBe("9 sep 2026");
	});

	it("drops the year only for the current year", () => {
		const now = new Date(2026, 11, 10);
		expect(format_short_date(new Date(2026, 2, 9), now)).toBe("9 mar");
		expect(format_short_date(new Date(2025, 2, 9), now)).toBe("9 mar 2025");
	});

	it("formats the month alone", () => {
		expect(format_month(new Date(2026, 0, 1))).toBe("jan");
	});
});
