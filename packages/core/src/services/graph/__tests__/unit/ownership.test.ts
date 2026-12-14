import { describe, expect, test } from "bun:test";
import { GITHUB_OWNED_TASK_FIELDS } from "@devpad/schema";
import { owned_field_violations } from "../../ownership.js";

describe("owned_field_violations", () => {
	test("an active mirror locks title/description from user and api writers", () => {
		expect(owned_field_violations(true, ["title"], "user")).toEqual(["title"]);
		expect(owned_field_violations(true, ["description"], "api")).toEqual(["description"]);
		expect(owned_field_violations(true, ["title", "description"], "user")).toEqual(["title", "description"]);
	});

	test("only owned fields are reported; local fields never are", () => {
		expect(owned_field_violations(true, ["priority", "progress", "parent_id", "rank"], "api")).toEqual([]);
		expect(owned_field_violations(true, ["priority", "title"], "user")).toEqual(["title"]);
	});

	test("the github (mirror) writer passes the guard for every field", () => {
		for (const field of GITHUB_OWNED_TASK_FIELDS) {
			expect(owned_field_violations(true, [field], "github")).toEqual([]);
		}
		expect(owned_field_violations(true, ["title", "description"], "github")).toEqual([]);
	});

	test("a detached mirror unlocks every field", () => {
		expect(owned_field_violations(false, ["title", "description"], "user")).toEqual([]);
	});

	test("the guard fires only for fields that actually changed", () => {
		expect(owned_field_violations(true, [], "user")).toEqual([]);
	});
});
