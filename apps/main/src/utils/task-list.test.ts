import { describe, expect, test } from "bun:test";
import { type ListedTask, list_tail, list_tasks, type TaskFilters } from "./task-list";

const make = (id: string, fields: Partial<ListedTask["task"]> = {}, tags: string[] = []): ListedTask => ({
	task: {
		id,
		title: id,
		progress: "UNSTARTED",
		priority: "LOW",
		visibility: "PRIVATE",
		end_time: null,
		updated_at: "2026-01-01T00:00:00.000Z",
		project_id: "project_a",
		...fields,
	},
	tags,
});

const FILTERS: TaskFilters = { sort: "upcoming", search: "", project: null, tag: null };

const ids = (tasks: ListedTask[], filters: Partial<TaskFilters> = {}) =>
	list_tasks(tasks, { ...FILTERS, ...filters }).tasks.map((t) => t.task.id);

describe("list_tasks", () => {
	test("upcoming orders by progress, priority, then due date, and hides completed", () => {
		const tasks = [
			make("done", { progress: "COMPLETED" }),
			make("later", { end_time: "2026-03-01" }),
			make("undated"),
			make("sooner", { end_time: "2026-02-01" }),
			make("urgent", { priority: "HIGH" }),
			make("doing", { progress: "IN_PROGRESS" }),
		];
		expect(ids(tasks)).toEqual(["doing", "urgent", "sooner", "later", "undated"]);
		expect(list_tasks(tasks, FILTERS).hidden_completed).toBe(1);
		expect(ids(tasks, { sort: "recent" })).toContain("done");
	});

	test("never lists archived, hidden or deleted tasks", () => {
		const tasks = [
			make("a", { visibility: "ARCHIVED" }),
			make("h", { visibility: "HIDDEN" }),
			make("d", { visibility: "DELETED" }),
			make("p"),
		];
		expect(ids(tasks, { sort: "recent" })).toEqual(["p"]);
	});

	test("filters by search, project and tag", () => {
		const tasks = [make("Alpha", {}, ["tag_1"]), make("beta", { project_id: "project_b" })];
		expect(ids(tasks, { search: "alp" })).toEqual(["Alpha"]);
		expect(ids(tasks, { project: "project_b" })).toEqual(["beta"]);
		expect(ids(tasks, { tag: "tag_1" })).toEqual(["Alpha"]);
	});

	test("names why the list is empty", () => {
		expect(list_tasks([], FILTERS).empty).toBe("no-tasks");
		expect(list_tasks([make("a")], { ...FILTERS, search: "zzz" }).empty).toBe("no-match");
		expect(list_tasks([make("a", { progress: "COMPLETED" })], FILTERS).empty).toBe("all-completed");
		expect(list_tasks([make("a")], FILTERS).empty).toBeNull();
	});
});

describe("ordering is the same on the server and in any browser", () => {
	test("a stamp without a zone is read as UTC", () => {
		const tasks = [
			make("sqlite", { updated_at: "2026-01-01 12:00:00" }),
			make("iso", { updated_at: "2026-01-01T11:00:00.000Z" }),
		];
		const zone = process.env.TZ;
		const order_in = (tz: string) => {
			process.env.TZ = tz;
			return ids(tasks, { sort: "recent" });
		};
		const orders = ["UTC", "Australia/Adelaide", "America/New_York"].map(order_in);
		process.env.TZ = zone;
		expect(orders).toEqual([
			["sqlite", "iso"],
			["sqlite", "iso"],
			["sqlite", "iso"],
		]);
	});
});

describe("list_tail", () => {
	test("counts shown and hidden tasks", () => {
		expect(list_tail({ tasks: [make("a")], hidden_completed: 0 })).toBe("1 task");
		expect(list_tail({ tasks: [make("a"), make("b")], hidden_completed: 3 })).toBe("2 tasks · 3 completed hidden");
	});
});
