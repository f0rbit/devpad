/**
 * #186 — `-f table` used to pass raw nested API objects (e.g. the
 * `TaskWithDetails` shape) straight into console-table-printer, rendering
 * `[object Object]` in every complex cell. Every list/get surface now goes
 * through an explicit projection whose cells are strings via `to_cell`.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	api_key_row,
	created_key_row,
	github_branch_row,
	github_repo_row,
	goal_row,
	history_row,
	is_record,
	milestone_row,
	print_table,
	project_row,
	tag_row,
	task_row,
	to_cell,
} from "../../src/table";

const realistic_task_with_details = {
	task: {
		id: "task_abc123",
		title: "fix table output",
		progress: "IN_PROGRESS",
		priority: "HIGH",
		visibility: "PRIVATE",
		project_id: "proj_devpad",
		owner_id: "user_1",
		parent_id: "task_parent",
		rev: 3,
		created_at: "2026-12-01 10:00:00",
		updated_at: "2026-12-04 18:30:00",
	},
	codebase_tasks: {
		id: "cbt_1",
		project_id: "proj_devpad",
		branch: "main",
		context: ["packages/cli/src/index.ts", "packages/cli/src/table.ts"],
		updated_at: "2026-12-04 18:30:00",
	},
	tags: ["bug", "cli"],
};

let log_buffer: string[];
let orig_log: typeof console.log;

beforeEach(() => {
	log_buffer = [];
	orig_log = console.log;
	console.log = ((...args: unknown[]) => log_buffer.push(args.map(String).join(" "))) as typeof console.log;
});

afterEach(() => {
	console.log = orig_log;
});

describe("to_cell", () => {
	test("strings pass through; null/undefined render empty", () => {
		expect(to_cell("plain")).toBe("plain");
		expect(to_cell(null)).toBe("");
		expect(to_cell(undefined)).toBe("");
	});

	test("numbers and booleans stringify", () => {
		expect(to_cell(7)).toBe("7");
		expect(to_cell(true)).toBe("true");
		expect(to_cell(false)).toBe("false");
	});

	test("nested objects and arrays render as JSON, never [object Object]", () => {
		expect(to_cell({ a: 1 })).toBe('{"a":1}');
		expect(to_cell([1, 2])).toBe("[1,2]");
		expect(to_cell(new Map())).not.toContain("[object Object]");
	});
});

describe("task_row", () => {
	test("flattens the nested TaskWithDetails shape into string cells", () => {
		const row = task_row(realistic_task_with_details);
		expect(row).toEqual({
			id: "task_abc123",
			title: "fix table output",
			progress: "IN_PROGRESS",
			priority: "HIGH",
			project: "proj_devpad",
			updated_at: "2026-12-04 18:30:00",
		});
	});

	test("accepts a flat task row too", () => {
		const row = task_row({ id: "task_1", title: "flat", priority: "LOW" });
		expect(row.id).toBe("task_1");
		expect(row.title).toBe("flat");
	});

	test("missing fields render empty, never [object Object]", () => {
		const row = task_row({ task: {} });
		expect(Object.values(row).join(" ")).not.toContain("[object Object]");
		expect(row.id).toBe("");
	});
});

describe("print_table", () => {
	test("renders a realistic nested task list without [object Object] in any cell", () => {
		print_table([realistic_task_with_details, realistic_task_with_details], task_row);
		const printed = log_buffer.join("\n");
		expect(printed).not.toContain("[object Object]");
		expect(printed).toContain("task_abc123");
		expect(printed).toContain("fix table output");
	});

	test("a non-array result renders as a single row", () => {
		print_table({ task: { id: "task_1", title: "solo" } }, task_row);
		const printed = log_buffer.join("\n");
		expect(printed).not.toContain("[object Object]");
		expect(printed).toContain("task_1");
	});

	test("each projection keeps its output free of [object Object]", () => {
		const fixtures: Array<[unknown, (item: unknown) => Record<string, string>]> = [
			[
				{ id: "proj_1", project_id: "my-tool", name: "My Tool", status: "DEVELOPMENT", visibility: "PRIVATE" },
				project_row,
			],
			[{ id: "ms_1", name: "v2.5", project_id: "proj_1", target_version: "2.5.0" }, milestone_row],
			[{ id: "goal_1", name: "ship it", milestone_id: "ms_1", target_time: "2026-12-31" }, goal_row],
			[{ id: "tag_1", title: "bug", color: "red" }, tag_row],
			[{ name: "devpad", full_name: "f0rbit/devpad", private: true, default_branch: "main" }, github_repo_row],
			[{ name: "main", commit: { sha: "572d9320" } }, github_branch_row],
			[{ id: "apikey_1", name: "ci", scope: "all", project_id: null, enabled: 1, last_used_at: null }, api_key_row],
			[
				{ message: "ok", key: { key: { id: "apikey_2", name: "n", scope: "devpad" }, raw_key: "pk_x" } },
				created_key_row,
			],
			[{ id: "action_1", type: "CREATE_TASK", created_at: "2026-12-01" }, history_row],
		];
		for (const [fixture, project_row_fn] of fixtures) {
			log_buffer = [];
			print_table([fixture], project_row_fn);
			expect(log_buffer.join("\n")).not.toContain("[object Object]");
		}
	});

	test("created_key_row digs the ApiKey out of the creation envelope", () => {
		const row = created_key_row({ message: "ok", key: { key: { id: "apikey_2" }, raw_key: "pk_x" } });
		expect(row.id).toBe("apikey_2");
	});
});

describe("is_record", () => {
	test("objects yes, arrays/no/other primitives no", () => {
		expect(is_record({})).toBe(true);
		expect(is_record([])).toBe(false);
		expect(is_record(null)).toBe(false);
		expect(is_record("x")).toBe(false);
	});
});
