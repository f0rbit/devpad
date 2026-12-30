import { describe, expect, test } from "bun:test";
import {
	milestones_href,
	project_list_href,
	project_view,
	type ProjectViewInput,
	remembered_tab,
} from "./project-view";

const view_of = (input: Partial<ProjectViewInput>) =>
	project_view({ mobile: false, view: null, group: null, node: null, cookie: null, ...input });

const FLAT = { tab: "list", mode: "flat" } as const;

describe("project_view", () => {
	test("defaults to the canvas, then the saved preference", () => {
		expect(view_of({})).toEqual({ tab: "canvas" });
		expect(view_of({ cookie: "list" })).toEqual(FLAT);
	});

	test("an explicit view beats the cookie", () => {
		expect(view_of({ view: "canvas", cookie: "list" })).toEqual({ tab: "canvas" });
		expect(view_of({ view: "list", cookie: "canvas" })).toEqual(FLAT);
	});

	test("group and node open the nested list", () => {
		expect(view_of({ view: "list", group: "parent" })).toEqual({ tab: "list", mode: "parent", node: null });
		expect(view_of({ view: "list", node: "task_1" })).toEqual({ tab: "list", mode: "parent", node: "task_1" });
		expect(view_of({ node: "task_1" })).toEqual({ tab: "list", mode: "parent", node: "task_1" });
		expect(view_of({ view: "list", group: "none" })).toEqual(FLAT);
	});

	test("a phone only ever gets the list", () => {
		expect(view_of({ mobile: true, view: "canvas", cookie: "canvas" })).toEqual(FLAT);
		expect(view_of({ mobile: true, node: "task_1" })).toEqual({ tab: "list", mode: "parent", node: "task_1" });
	});
});

describe("remembered_tab", () => {
	test("only an explicit desktop choice is saved", () => {
		expect(remembered_tab({ mobile: false, view: "list" })).toBe("list");
		expect(remembered_tab({ mobile: false, view: "canvas" })).toBe("canvas");
		expect(remembered_tab({ mobile: false, view: null })).toBeNull();
		expect(remembered_tab({ mobile: false, view: "grid" })).toBeNull();
		expect(remembered_tab({ mobile: true, view: "list" })).toBeNull();
	});
});

describe("project_list_href", () => {
	test("encodes the slug and carries the grouping", () => {
		expect(milestones_href("devpad")).toBe("/project/devpad?view=list&group=parent&lens=milestones");
		expect(milestones_href("devpad", "?view=canvas&ref=x")).toBe(
			"/project/devpad?view=list&ref=x&group=parent&lens=milestones",
		);
		expect(project_list_href("my slug")).toBe("/project/my%20slug?view=list");
		expect(project_list_href("devpad", "parent")).toBe("/project/devpad?view=list&group=parent");
	});
});
