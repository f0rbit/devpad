import { describe, expect, test } from "bun:test";
import { clip_summary, SUMMARY_MAX_WORDS, summary_violation, summary_word_count } from "../summary.js";

const words = (count: number) => Array.from({ length: count }, (_, i) => `w${String(i)}`).join(" ");

describe("summary word limit", () => {
	test("counts whitespace-separated words", () => {
		expect(summary_word_count("")).toBe(0);
		expect(summary_word_count("  one\ttwo\n three  ")).toBe(3);
	});

	test("clips only past the limit", () => {
		const exact = words(SUMMARY_MAX_WORDS);
		expect(clip_summary(exact)).toBe(exact);
		expect(clip_summary(words(SUMMARY_MAX_WORDS + 5))).toBe(`${exact}…`);
	});

	test("refuses a new or changed long summary and grandfathers an unchanged one", () => {
		const long = words(34);
		const message = "summary is 34 words; the limit is 20. Put the detail in description.";
		expect(summary_violation(long)).toBe(message);
		expect(summary_violation(long, "short")).toBe(message);
		expect(summary_violation(long, long)).toBeNull();
		expect(summary_violation(words(20))).toBeNull();
		expect(summary_violation(null, long)).toBeNull();
		expect(summary_violation(undefined)).toBeNull();
	});
});
