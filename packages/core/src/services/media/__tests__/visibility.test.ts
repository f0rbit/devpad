import type { FilterItemType } from "@devpad/schema/media";
import { describe, expect, test } from "bun:test";
import {
	fully_hidden,
	GITHUB_REPO_DEFAULT,
	include_rows_for,
	type RepoRule,
	repo_visibility,
} from "../timeline/visibility";

const REPO = "f0rbit/devpad";
const ITEM_TYPES: FilterItemType[] = ["commit", "pull_request"];
const RULE_TYPES: Array<FilterItemType | null> = [null, "commit", "pull_request"];

const rule = (filter_type: "include" | "exclude", item_type: FilterItemType | null, filter_value = REPO): RepoRule => ({
	filter_type,
	filter_value,
	item_type,
});

const covers = (rule_type: FilterItemType | null, item_type: FilterItemType): boolean =>
	rule_type === null || rule_type === item_type;

describe("repo_visibility — exhaustive matrix", () => {
	test("default is hidden", () => {
		expect(GITHUB_REPO_DEFAULT).toBe("hidden");
	});

	for (const item_type of ITEM_TYPES) {
		test(`no rule hides ${item_type}`, () => {
			expect(repo_visibility([], REPO, item_type)).toBe(false);
		});

		for (const rule_type of RULE_TYPES) {
			test(`include(${String(rule_type)}) → ${item_type}`, () => {
				expect(repo_visibility([rule("include", rule_type)], REPO, item_type)).toBe(covers(rule_type, item_type));
			});

			test(`exclude(${String(rule_type)}) → ${item_type} stays hidden`, () => {
				expect(repo_visibility([rule("exclude", rule_type)], REPO, item_type)).toBe(false);
			});

			for (const include_type of RULE_TYPES) {
				test(`include(${String(include_type)}) + exclude(${String(rule_type)}) → ${item_type}`, () => {
					const rules = [rule("include", include_type), rule("exclude", rule_type)];
					const expected = covers(include_type, item_type) && !covers(rule_type, item_type);
					expect(repo_visibility(rules, REPO, item_type)).toBe(expected);
				});
			}
		}
	}

	test("repo comparison is case-insensitive", () => {
		expect(repo_visibility([rule("include", null, "F0rbit/DevPad")], REPO, "commit")).toBe(true);
		expect(repo_visibility([rule("include", null), rule("exclude", null, "F0RBIT/DEVPAD")], REPO, "commit")).toBe(
			false,
		);
	});

	test("rules for another repo never apply", () => {
		expect(repo_visibility([rule("include", null, "f0rbit/other")], REPO, "commit")).toBe(false);
		expect(repo_visibility([rule("include", null), rule("exclude", null, "f0rbit/other")], REPO, "commit")).toBe(true);
	});

	test("an explicit visible default flips only step 3", () => {
		expect(repo_visibility([], REPO, "commit", "visible")).toBe(true);
		expect(repo_visibility([rule("exclude", null)], REPO, "commit", "visible")).toBe(false);
	});
});

describe("fully_hidden", () => {
	test("no rules → fully hidden", () => {
		expect(fully_hidden([], REPO)).toBe(true);
	});

	test("any visible type → not fully hidden", () => {
		expect(fully_hidden([rule("include", "commit")], REPO)).toBe(false);
		expect(fully_hidden([rule("include", "pull_request")], REPO)).toBe(false);
		expect(fully_hidden([rule("include", null)], REPO)).toBe(false);
	});

	test("include with matching exclude → fully hidden", () => {
		expect(fully_hidden([rule("include", "commit"), rule("exclude", null)], REPO)).toBe(true);
		expect(fully_hidden([rule("include", null), rule("exclude", "commit")], REPO)).toBe(false);
	});
});

describe("include_rows_for — panel state → rows", () => {
	test("visible + both types → one null row", () => {
		expect(include_rows_for({ repo: REPO, visible: true, commits: true, pull_requests: true })).toEqual([
			{ item_type: null },
		]);
	});

	test("one type only → one typed row", () => {
		expect(include_rows_for({ repo: REPO, visible: true, commits: true, pull_requests: false })).toEqual([
			{ item_type: "commit" },
		]);
		expect(include_rows_for({ repo: REPO, visible: true, commits: false, pull_requests: true })).toEqual([
			{ item_type: "pull_request" },
		]);
	});

	test("not visible → no rows", () => {
		expect(include_rows_for({ repo: REPO, visible: false, commits: false, pull_requests: false })).toEqual([]);
	});

	test("rows round-trip through the evaluator", () => {
		for (const commits of [true, false]) {
			for (const pull_requests of [true, false]) {
				const visible = commits || pull_requests;
				const rules = include_rows_for({ repo: REPO, visible, commits, pull_requests }).map(({ item_type }) =>
					rule("include", item_type),
				);
				expect(repo_visibility(rules, REPO, "commit")).toBe(commits);
				expect(repo_visibility(rules, REPO, "pull_request")).toBe(pull_requests);
			}
		}
	});
});
