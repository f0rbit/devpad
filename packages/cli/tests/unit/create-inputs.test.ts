/**
 * Every `create` command's payload, run through the schema its tool validates
 * with (issue #178 part 4), so a CLI flag can't drift from the wire shape.
 */
import { describe, expect, test } from "bun:test";
import { upsert_goal, upsert_milestone, upsert_project_input, upsert_todo } from "@devpad/schema/validation";
import { build_projects_create_input } from "../../src/commands/projects";
import {
	build_goal_create_input,
	build_milestone_create_input,
	build_task_create_input,
} from "../../src/create-inputs";

describe("create payloads parse against their schemas", () => {
	test("tasks create", () => {
		const input = build_task_create_input(
			{ title: "t", project: "p", summary: "s", description: "d", priority: "high", status: "in_progress" },
			"u",
		);
		expect(upsert_todo.parse(input)).toMatchObject({ description: "d", priority: "HIGH", progress: "IN_PROGRESS" });
	});

	test("projects create", () => {
		const input = build_projects_create_input({
			name: "My Project",
			projectId: "mine",
			repoUrl: "https://github.test.invalid/o/r",
			spec: "the spec",
		});
		expect(upsert_project_input.parse(input)).toMatchObject({
			project_id: "mine",
			repo_url: "https://github.test.invalid/o/r",
			specification: "the spec",
		});
	});

	test("milestones create", () => {
		const input = build_milestone_create_input({ name: "m", project: "p", targetVersion: "1.0" });
		expect(upsert_milestone.parse(input)).toMatchObject({ project_id: "p", target_version: "1.0" });
	});

	test("goals create", () => {
		const input = build_goal_create_input({ name: "g", milestone: "m", description: "d" });
		expect(upsert_goal.parse(input)).toMatchObject({ milestone_id: "m", description: "d" });
	});
});
