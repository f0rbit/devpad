import { describe, expect, test } from "bun:test";
import type { Progress } from "./task-status";
import {
	advanceTaskProgress,
	canProgress,
	getNextProgress,
	isProgressClickable,
	is_completion_locked,
	priority_flag_of,
} from "./task-status";

describe("priority_flag_of", () => {
	test("flags every unfinished task and no completed one", () => {
		expect(priority_flag_of({ priority: "HIGH", progress: "UNSTARTED" })).toBe("HIGH");
		expect(priority_flag_of({ priority: "LOW", progress: "IN_PROGRESS" })).toBe("LOW");
		expect(priority_flag_of({ priority: "HIGH", progress: "COMPLETED" })).toBeNull();
	});
});

describe("is_completion_locked", () => {
	test.each([
		[{ locked_fields: [] }, false],
		[{ locked_fields: ["title"] }, true],
		[{ locked_fields: ["title", "description"] }, true],
		[{ locked_fields: undefined }, false],
		[{}, false],
		[null, false],
		[undefined, false],
	])("%p → %p", (task, expected) => {
		expect(is_completion_locked(task)).toBe(expected);
	});
});

const STEP_CASES: Array<[Progress, boolean, Progress | null]> = [
	["UNSTARTED", false, "IN_PROGRESS"],
	["IN_PROGRESS", false, "COMPLETED"],
	["COMPLETED", false, null],
	["UNSTARTED", true, "IN_PROGRESS"],
	["IN_PROGRESS", true, null],
	["COMPLETED", true, null],
];

describe("step table (github owns done on a locked task, AD-7)", () => {
	test.each(STEP_CASES)("%p locked=%p → %p", (progress, locked, expected) => {
		expect(getNextProgress(progress, locked)).toBe(expected);
	});
});

const CLICK_CASES: Array<[Progress, boolean, boolean]> = [
	["UNSTARTED", false, true],
	["IN_PROGRESS", false, true],
	["COMPLETED", false, false],
	["UNSTARTED", true, true],
	["IN_PROGRESS", true, false],
	["COMPLETED", true, false],
];

describe("isProgressClickable", () => {
	test.each(CLICK_CASES)("%p locked=%p → %p", (progress, locked, expected) => {
		expect(isProgressClickable(progress, locked)).toBe(expected);
	});
});

const CAN_PROGRESS_CASES: Array<[Progress, boolean, boolean]> = [
	["UNSTARTED", false, true],
	["IN_PROGRESS", false, true],
	["COMPLETED", false, false],
	["IN_PROGRESS", true, false],
];

describe("canProgress", () => {
	test.each(CAN_PROGRESS_CASES)("%p locked=%p → %p", (progress, locked, expected) => {
		expect(canProgress(progress, locked)).toBe(expected);
	});
});

describe("advanceTaskProgress with a locked task", () => {
	test("locked IN_PROGRESS sends nothing and calls no callback", async () => {
		let called = false;
		await advanceTaskProgress("task_1", "user_1", "IN_PROGRESS", { onSuccess: () => (called = true) }, true);
		expect(called).toBe(false);
	});

	// todo ↔ doing stays user-owned on a mirror: the step decision itself is
	// covered by the step table above; the request path is integration territory.
	test("locked UNSTARTED's next step is IN_PROGRESS", () => {
		expect(getNextProgress("UNSTARTED", true)).toBe("IN_PROGRESS");
		expect(isProgressClickable("UNSTARTED", true)).toBe(true);
	});
});
