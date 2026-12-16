import { describe, expect, test } from "bun:test";
import { is_trusted_author } from "../../task-issues.js";

describe("is_trusted_author (AD-16)", () => {
	test("OWNER / MEMBER / COLLABORATOR are trusted, with or without an App slug", () => {
		for (const association of ["OWNER", "MEMBER", "COLLABORATOR"]) {
			expect(is_trusted_author(association, "octocat", null)).toBe(true);
			expect(is_trusted_author(association, "octocat", "devpad")).toBe(true);
		}
	});

	test("a CONTRIBUTOR is not trusted", () => {
		expect(is_trusted_author("CONTRIBUTOR", "octocat", "devpad")).toBe(false);
	});

	test("NONE (and FIRST_TIMER / unknown / missing) is not trusted", () => {
		for (const association of ["NONE", "FIRST_TIMER", "FIRST_TIME_CONTRIBUTOR", "MANNEQUIN", "whatever", null]) {
			expect(is_trusted_author(association, "octocat", "devpad")).toBe(false);
		}
	});

	test("the devpad App's own bot is trusted whatever its association", () => {
		expect(is_trusted_author("NONE", "devpad[bot]", "devpad")).toBe(true);
		expect(is_trusted_author(null, "devpad[bot]", "devpad")).toBe(true);
		expect(is_trusted_author("CONTRIBUTOR", "DevPad[bot]", "devpad")).toBe(true);
	});

	test("another bot, or the bare slug without the [bot] suffix, is not trusted", () => {
		expect(is_trusted_author("NONE", "dependabot[bot]", "devpad")).toBe(false);
		expect(is_trusted_author("NONE", "devpad", "devpad")).toBe(false);
		expect(is_trusted_author("NONE", "devpad[bot]x", "devpad")).toBe(false);
	});

	test("an unconfigured App (null slug) only trusts by association — fail closed", () => {
		expect(is_trusted_author("NONE", "devpad[bot]", null)).toBe(false);
		expect(is_trusted_author(null, null, "devpad")).toBe(false);
	});
});
