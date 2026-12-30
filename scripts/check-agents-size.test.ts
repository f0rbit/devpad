import { describe, expect, test } from "bun:test";
import { count_words, size_problem, WORD_LIMIT } from "./check-agents-size";

describe("check-agents-size", () => {
	test("counts whitespace-separated words", () => {
		expect(count_words("  one two\n\nthree\t| \n")).toBe(4);
	});

	test("allows the limit and rejects one word more", () => {
		expect(size_problem(WORD_LIMIT)).toBeNull();
		expect(size_problem(WORD_LIMIT + 1)).toContain(".claude/skills/");
	});
});
