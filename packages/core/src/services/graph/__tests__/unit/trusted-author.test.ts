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

	test("the devpad App's own bot is trusted only when filed on the USER channel (AD-25)", () => {
		expect(is_trusted_author("NONE", "devpad[bot]", "devpad", "user")).toBe(true);
		expect(is_trusted_author(null, "devpad[bot]", "devpad", "user")).toBe(true);
		expect(is_trusted_author("CONTRIBUTOR", "DevPad[bot]", "devpad", "user")).toBe(true);
		// An api-key filing, or a pre-0032 row (null), fails closed.
		expect(is_trusted_author("NONE", "devpad[bot]", "devpad", "api")).toBe(false);
		expect(is_trusted_author("NONE", "devpad[bot]", "devpad", null)).toBe(false);
		// The default keeps the AD-25 fail-closed shape for old callers.
		expect(is_trusted_author("NONE", "devpad[bot]", "devpad")).toBe(false);
	});

	test("another bot, or the bare slug without the [bot] suffix, is not trusted", () => {
		expect(is_trusted_author("NONE", "dependabot[bot]", "devpad", "user")).toBe(false);
		expect(is_trusted_author("NONE", "devpad", "devpad", "user")).toBe(false);
		expect(is_trusted_author("NONE", "devpad[bot]x", "devpad", "user")).toBe(false);
	});

	test("an unconfigured App (null slug) only trusts by association — fail closed", () => {
		expect(is_trusted_author("NONE", "devpad[bot]", null, "user")).toBe(false);
		expect(is_trusted_author(null, null, "devpad", "user")).toBe(false);
	});

	test("filed_via never downgrades the association rule", () => {
		expect(is_trusted_author("OWNER", "octocat", "devpad", "api")).toBe(true);
		expect(is_trusted_author("MEMBER", "octocat", "devpad", null)).toBe(true);
	});
});
