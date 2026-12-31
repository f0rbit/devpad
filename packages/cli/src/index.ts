#!/usr/bin/env bun

import { ApiClient, getTool } from "@devpad/api";
import chalk from "chalk";
import { Command } from "commander";
import { register_admin_commands } from "./admin-commands";
import { register_pipelines_commands } from "./commands/pipelines";
import { action_projects_create } from "./commands/projects";
import { register_graph_commands } from "./graph-commands";
import { register_github_commands } from "./github-commands";
import { inbox_deps, register_inbox_commands } from "./inbox/commands";
import { register_interface_commands } from "./interface-commands";
import { register_login_commands, resolve_api_key } from "./login";
import { register_plans_commands } from "./plans-commands";
import { register_reviews_commands } from "./reviews-commands";
import { register_signoff_commands } from "./signoff-commands";
import { register_upstream_commands } from "./upstream-commands";
import { created_output_mode, print_created } from "./output";
import { make_spinner as createSpinner } from "./printer";
import {
	api_key_row,
	created_key_row,
	goal_row,
	history_row,
	milestone_row,
	print_table,
	project_row,
	tag_row,
	task_row,
	type RowProjection,
	github_branch_row,
} from "./table";
import { err, ok, type Result } from "@f0rbit/corpus";
import { resolve_owner_id } from "./task-progress";
import { build_goal_create_input, build_milestone_create_input, build_task_create_input } from "./create-inputs";
import { SUMMARY_MAX_WORDS, summary_violation } from "@devpad/schema";
import { parse_task_response } from "./task-response";
import { type TaskUpdateOptions, build_task_update_input } from "./task-update";
import { cli_version } from "./version";

// Helper to get API client — key from the SecretStore (Keychain) first,
// then the DEVPAD_API_KEY env fallback (task 3.2).
function api_base_url(): string {
	return process.env.DEVPAD_BASE_URL || "https://devpad.tools/api/v1";
}

function try_api_client(): Result<ApiClient, string> {
	const base_url = api_base_url();
	const apiKey = resolve_api_key(base_url);

	if (!apiKey) return err(NO_API_KEY);

	return ok(
		new ApiClient({
			api_key: apiKey,
			base_url,
		}),
	);
}

const NO_API_KEY = "no devpad API key found";

function getApiClient(): ApiClient {
	const client = try_api_client();
	if (client.ok) return client.value;
	console.error(chalk.red(`Error: ${client.error}`));
	console.error(chalk.yellow("Run `devpad login`, or set the DEVPAD_API_KEY environment variable"));
	process.exit(1);
}

// Helper to handle errors
function handleError(error: unknown) {
	const message = error instanceof Error ? error.message : String(error);
	console.error(chalk.red(`Error: ${message}`));
	process.exit(1);
}

type NamedEntity = { name: string; id: string };

function is_named_entity(value: unknown): value is NamedEntity {
	return typeof value === "object" && value !== null && "name" in value && "id" in value;
}

/**
 * #186: the table path can never receive raw API objects — every caller must
 * supply an explicit per-command projection, and every projected cell is a
 * string, so `[object Object]` is unrepresentable.
 */
async function formatOutput(data: unknown, format: string, project_row_fn: RowProjection) {
	if (format === "json") {
		const output = JSON.stringify(data, null, 2) + "\n";
		const flushed = process.stdout.write(output);
		if (!flushed) {
			await new Promise<void>((resolve) => process.stdout.once("drain", resolve));
		}
	} else if (format === "table") {
		print_table(data, project_row_fn);
	} else {
		console.log(data);
	}
}

const program = new Command();

program.name("devpad").description("CLI for devpad project and task management").version(cli_version);

// Projects command group
const projects = program.command("projects").description("Manage projects");

projects
	.command("list")
	.description("List all projects")
	.option("--private", "Include private projects", true)
	.option("-f, --format <format>", "Output format (json|table)", "json")
	.action(async (options) => {
		const spinner = createSpinner("Fetching projects...").start();
		try {
			const tool = getTool("devpad_projects_list");
			if (!tool) throw new Error("Tool not found");

			const client = getApiClient();
			const result = await tool.execute(client, { private: options.private });
			spinner.succeed("Projects fetched");
			await formatOutput(result, options.format, project_row);
		} catch (error) {
			spinner.fail("Failed to fetch projects");
			handleError(error);
		}
	});

projects
	.command("get <idOrName>")
	.description("Get a project by ID or name")
	.option("-f, --format <format>", "Output format (json|table)", "json")
	.action(async (idOrName, options) => {
		const spinner = createSpinner("Fetching project...").start();
		try {
			const tool = getTool("devpad_projects_get");
			if (!tool) throw new Error("Tool not found");

			const client = getApiClient();
			// Try ID first, then name
			const input = idOrName.includes("-") ? { id: idOrName } : { name: idOrName };
			const result = await tool.execute(client, input);
			spinner.succeed("Project fetched");
			await formatOutput(result, options.format, project_row);
		} catch (error) {
			spinner.fail("Failed to fetch project");
			handleError(error);
		}
	});

projects
	.command("create")
	.description("Create a new project")
	.requiredOption("-n, --name <name>", "Project name")
	.option("-d, --description <description>", "Project description")
	.option("--private", "Make project private (the default visibility)", false)
	.option("--public", "Make project public", false)
	.option("--id <id>", "Project slug (defaults to the slugified name)")
	.option("--project-id <id>", "Same as --id")
	.option("--repo-url <url>", "Repository URL")
	.option("--spec <text>", "Project specification")
	.option("--json", "Print the full created project as JSON (only JSON on stdout)", false)
	.option("--quiet", "Print only the created project's id", false)
	.action(async (options) => {
		await action_projects_create(getApiClient)(options);
	});

projects
	.command("delete <id>")
	.description("Delete a project")
	.option("-y, --yes", "Skip confirmation", false)
	.action(async (id, options) => {
		if (!options.yes) {
			console.error(chalk.yellow("Are you sure you want to delete this project? Use --yes to confirm"));
			process.exit(1);
		}

		const spinner = createSpinner("Deleting project...").start();
		try {
			const tool = getTool("devpad_projects_delete");
			if (!tool) throw new Error("Tool not found");

			const client = getApiClient();
			await tool.execute(client, { id });
			spinner.succeed("Project deleted");
		} catch (error) {
			spinner.fail("Failed to delete project");
			handleError(error);
		}
	});

projects
	.command("history <id>")
	.description("Get project history")
	.option("-f, --format <format>", "Output format (json|table)", "json")
	.action(async (id, options) => {
		const spinner = createSpinner("Fetching project history...").start();
		try {
			const tool = getTool("devpad_projects_history");
			if (!tool) throw new Error("Tool not found");

			const client = getApiClient();
			const result = await tool.execute(client, { project_id: id });
			spinner.succeed("Project history fetched");
			await formatOutput(result, options.format, history_row);
		} catch (error) {
			spinner.fail("Failed to fetch project history");
			handleError(error);
		}
	});

// Tasks command group
const tasks = program.command("tasks").description("Manage tasks");

tasks
	.command("list")
	.description("List tasks")
	.option("-p, --project <id>", "Filter by project ID")
	.option("-t, --tag <id>", "Filter by tag ID")
	.option("-f, --format <format>", "Output format (json|table)", "json")
	.action(async (options) => {
		const spinner = createSpinner("Fetching tasks...").start();
		try {
			const tool = getTool("devpad_tasks_list");
			if (!tool) throw new Error("Tool not found");

			const client = getApiClient();
			const result = await tool.execute(client, {
				project_id: options.project,
				tag_id: options.tag,
			});
			spinner.succeed("Tasks fetched");
			await formatOutput(result, options.format, task_row);
		} catch (error) {
			spinner.fail("Failed to fetch tasks");
			handleError(error);
		}
	});

tasks
	.command("get <id>")
	.description("Get a task by ID")
	.option("-f, --format <format>", "Output format (json|table)", "json")
	.action(async (id, options) => {
		const spinner = createSpinner("Fetching task...").start();
		try {
			const tool = getTool("devpad_tasks_get");
			if (!tool) throw new Error("Tool not found");

			const client = getApiClient();
			const result = await tool.execute(client, { id });
			spinner.succeed("Task fetched");
			await formatOutput(result, options.format, task_row);
		} catch (error) {
			spinner.fail("Failed to fetch task");
			handleError(error);
		}
	});

tasks
	.command("create")
	.description("Create a new task")
	.requiredOption("-t, --title <title>", "Task title")
	.requiredOption("-p, --project <id>", "Project ID")
	.option("-s, --summary <summary>", `One-line summary (max ${String(SUMMARY_MAX_WORDS)} words)`)
	.option("-d, --description <text>", "Full task description")
	.option("--priority <priority>", "Task priority (low|medium|high)", "medium")
	.option("--status <status>", "Task status (todo|in_progress|done)", "todo")
	.option("--json", "Print the full created task as JSON (only JSON on stdout)", false)
	.option("--quiet", "Print only the created task's id", false)
	.action(async (options) => {
		const summary_error = summary_violation(options.summary);
		if (summary_error) handleError(new Error(summary_error));

		const spinner = createSpinner("Creating task...").start();
		try {
			const mode = created_output_mode(options);
			if (!mode.ok) throw new Error(mode.error);

			const tool = getTool("devpad_tasks_upsert");
			if (!tool) throw new Error("Tool not found");

			const client = getApiClient();
			const owner_id = await resolve_owner_id(client);
			const result = await tool.execute(client, build_task_create_input(options, owner_id));
			const { task } = parse_task_response(result);
			spinner.succeed(`Task "${task.title}" created`);
			print_created(mode.value, { id: task.id, object: result });
		} catch (error) {
			spinner.fail("Failed to create task");
			handleError(error);
		}
	});

tasks
	.command("update <id>")
	.description("Update a task (partial - only provided flags change)")
	.option("--status <status>", "Task status (todo|in_progress|done)")
	.option("-t, --title <title>", "Task title")
	.option("-s, --summary <summary>", `One-line summary (max ${String(SUMMARY_MAX_WORDS)} words)`)
	.option("-d, --description <text>", "Full task description")
	.option("--priority <priority>", "Task priority (low|medium|high)")
	.action(async (id, options: TaskUpdateOptions) => {
		const summary_error = summary_violation(options.summary);
		if (summary_error) handleError(new Error(summary_error));

		const input = build_task_update_input(id, options);
		if (!input) {
			handleError(
				new Error("No fields to update - pass at least one of --status, --title, --summary, --description, --priority"),
			);
			return;
		}

		const spinner = createSpinner("Updating task...").start();
		try {
			const tool = getTool("devpad_tasks_upsert");
			if (!tool) throw new Error("Tool not found");

			const client = getApiClient();
			const owner_id = await resolve_owner_id(client);
			const result = await tool.execute(client, { ...input, owner_id });
			const { task } = parse_task_response(result);
			spinner.succeed(`Task "${task.title}" updated`);
		} catch (error) {
			spinner.fail("Failed to update task");
			handleError(error);
		}
	});

tasks
	.command("done <id>")
	.description("Mark a task as done through the completion engine (bubbles an auto_children cascade up the tree)")
	.option("--json", "Print the raw { completed, bubbled, hooks_fired } response as JSON instead of a summary")
	.action(async (id: string, options: { json?: boolean }) => {
		const spinner = createSpinner("Marking task as done...").start();
		try {
			const get_tool = getTool("devpad_tasks_get");
			const done_tool = getTool("devpad_tasks_done");
			if (!get_tool || !done_tool) throw new Error("Tool not found");

			const client = getApiClient();
			const current = parse_task_response(await get_tool.execute(client, { id }));
			if (current.task.rev === undefined) throw new Error("Task response is missing rev");

			const result = await done_tool.execute(client, { id, base_rev: current.task.rev });

			if (options.json) {
				spinner.stop();
				console.log(JSON.stringify(result, null, 2));
				return;
			}

			const bubbled = Array.isArray((result as { bubbled?: unknown }).bubbled)
				? (result as { bubbled: { task: { title: string } }[] }).bubbled
				: [];
			const bubbled_note =
				bubbled.length > 0
					? ` (+${String(bubbled.length)} bubbled: ${bubbled.map((b) => b.task.title).join(", ")})`
					: "";
			spinner.succeed(`Task "${current.task.title}" marked as done${bubbled_note}`);
		} catch (error) {
			spinner.fail("Failed to mark task as done");
			handleError(error);
		}
	});

tasks
	.command("todo <id>")
	.description("Mark a task as todo")
	.action(async (id) => {
		const spinner = createSpinner("Marking task as todo...").start();
		try {
			const tool = getTool("devpad_tasks_upsert");
			if (!tool) throw new Error("Tool not found");

			const client = getApiClient();
			const owner_id = await resolve_owner_id(client);
			const result = await tool.execute(client, {
				id,
				owner_id,
				progress: "UNSTARTED",
			});
			const { task } = parse_task_response(result);
			spinner.succeed(`Task "${task.title}" marked as todo`);
		} catch (error) {
			spinner.fail("Failed to update task");
			handleError(error);
		}
	});

tasks
	.command("delete <id>")
	.description("Delete a task")
	.option("-y, --yes", "Skip confirmation", false)
	.option("--force", "Delete even if the task is protected by a user edit", false)
	.action(async (id, options) => {
		if (!options.yes) {
			console.error(chalk.yellow("Are you sure you want to delete this task? Use --yes to confirm"));
			process.exit(1);
		}

		const spinner = createSpinner("Deleting task...").start();
		try {
			const tool = getTool("devpad_tasks_delete");
			if (!tool) throw new Error("Tool not found");

			const client = getApiClient();
			await tool.execute(client, { id, force: options.force });
			spinner.succeed("Task deleted");
		} catch (error) {
			spinner.fail("Failed to delete task");
			handleError(error);
		}
	});

tasks
	.command("history <id>")
	.description("Get task history")
	.option("-f, --format <format>", "Output format (json|table)", "json")
	.action(async (id, options) => {
		const spinner = createSpinner("Fetching task history...").start();
		try {
			const tool = getTool("devpad_tasks_history");
			if (!tool) throw new Error("Tool not found");

			const client = getApiClient();
			const result = await tool.execute(client, { task_id: id });
			spinner.succeed("Task history fetched");
			await formatOutput(result, options.format, history_row);
		} catch (error) {
			spinner.fail("Failed to fetch task history");
			handleError(error);
		}
	});

// Milestones command group
const milestones = program.command("milestones").description("Manage milestones");

milestones
	.command("list")
	.description("List milestones")
	.option("-p, --project <id>", "Filter by project ID")
	.option("-f, --format <format>", "Output format (json|table)", "json")
	.action(async (options) => {
		const spinner = createSpinner("Fetching milestones...").start();
		try {
			const tool = getTool("devpad_milestones_list");
			if (!tool) throw new Error("Tool not found");

			const client = getApiClient();
			const result = await tool.execute(client, {
				project_id: options.project,
			});
			spinner.succeed("Milestones fetched");
			await formatOutput(result, options.format, milestone_row);
		} catch (error) {
			spinner.fail("Failed to fetch milestones");
			handleError(error);
		}
	});

milestones
	.command("create")
	.description("Create a new milestone")
	.requiredOption("-n, --name <name>", "Milestone name")
	.requiredOption("-p, --project <id>", "Project ID")
	.option("-d, --description <description>", "Milestone description")
	.option("--target-time <time>", "Target completion time")
	.option("--target-version <version>", "Target version")
	.option("--json", "Print the full created milestone as JSON (only JSON on stdout)", false)
	.option("--quiet", "Print only the created milestone's id", false)
	.action(async (options) => {
		const spinner = createSpinner("Creating milestone...").start();
		try {
			const mode = created_output_mode(options);
			if (!mode.ok) throw new Error(mode.error);

			const tool = getTool("devpad_milestones_upsert");
			if (!tool) throw new Error("Tool not found");

			const client = getApiClient();
			const result = await tool.execute(client, build_milestone_create_input(options));
			if (!is_named_entity(result)) throw new Error("Unexpected response from tool");
			spinner.succeed(`Milestone "${result.name}" created`);
			print_created(mode.value, { id: result.id, object: result });
		} catch (error) {
			spinner.fail("Failed to create milestone");
			handleError(error);
		}
	});

// Goals command group
const goals = program.command("goals").description("Manage goals");

goals
	.command("list")
	.description("List goals")
	.option("-f, --format <format>", "Output format (json|table)", "json")
	.action(async (options) => {
		const spinner = createSpinner("Fetching goals...").start();
		try {
			const tool = getTool("devpad_goals_list");
			if (!tool) throw new Error("Tool not found");

			const client = getApiClient();
			const result = await tool.execute(client, {});
			spinner.succeed("Goals fetched");
			await formatOutput(result, options.format, goal_row);
		} catch (error) {
			spinner.fail("Failed to fetch goals");
			handleError(error);
		}
	});

goals
	.command("create")
	.description("Create a new goal")
	.requiredOption("-n, --name <name>", "Goal name")
	.requiredOption("-m, --milestone <id>", "Milestone ID")
	.option("-d, --description <description>", "Goal description")
	.option("--target-time <time>", "Target completion time")
	.option("--json", "Print the full created goal as JSON (only JSON on stdout)", false)
	.option("--quiet", "Print only the created goal's id", false)
	.action(async (options) => {
		const spinner = createSpinner("Creating goal...").start();
		try {
			const mode = created_output_mode(options);
			if (!mode.ok) throw new Error(mode.error);

			const tool = getTool("devpad_goals_upsert");
			if (!tool) throw new Error("Tool not found");

			const client = getApiClient();
			const result = await tool.execute(client, build_goal_create_input(options));
			if (!is_named_entity(result)) throw new Error("Unexpected response from tool");
			spinner.succeed(`Goal "${result.name}" created`);
			print_created(mode.value, { id: result.id, object: result });
		} catch (error) {
			spinner.fail("Failed to create goal");
			handleError(error);
		}
	});

// Tags command group
const tags = program.command("tags").description("Manage tags");

tags
	.command("list")
	.description("List tags")
	.option("-f, --format <format>", "Output format (json|table)", "json")
	.action(async (options) => {
		const spinner = createSpinner("Fetching tags...").start();
		try {
			const tool = getTool("devpad_tags_list");
			if (!tool) throw new Error("Tool not found");

			const client = getApiClient();
			const result = await tool.execute(client, {});
			spinner.succeed("Tags fetched");
			await formatOutput(result, options.format, tag_row);
		} catch (error) {
			spinner.fail("Failed to fetch tags");
			handleError(error);
		}
	});

// GitHub command group
const github = program.command("github").description("GitHub integration");

register_github_commands(github, getApiClient);

github
	.command("branches <owner> <repo>")
	.description("List branches for a GitHub repository")
	.option("-f, --format <format>", "Output format (json|table)", "json")
	.action(async (owner, repo, options) => {
		const spinner = createSpinner("Fetching branches...").start();
		try {
			const tool = getTool("devpad_github_branches");
			if (!tool) throw new Error("Tool not found");

			const client = getApiClient();
			const result = await tool.execute(client, { owner, repo });
			spinner.succeed("Branches fetched");
			await formatOutput(result, options.format, github_branch_row);
		} catch (error) {
			spinner.fail("Failed to fetch branches");
			handleError(error);
		}
	});

// API keys command group (task A3.1 — per-project scoped keys)
const keysCmd = program.command("keys").description("Manage API keys");

keysCmd
	.command("list")
	.description("List your API keys")
	.option("-f, --format <format>", "Output format (json|table)", "json")
	.action(async (options) => {
		const spinner = createSpinner("Fetching API keys...").start();
		try {
			const client = getApiClient();
			const result = await client.auth.keys.list();
			if (!result.ok) throw new Error(result.error.message);
			spinner.succeed("API keys fetched");
			await formatOutput(result.value, options.format, api_key_row);
		} catch (error) {
			spinner.fail("Failed to fetch API keys");
			handleError(error);
		}
	});

keysCmd
	.command("create")
	.description("Create a new API key")
	.option("-n, --name <name>", "Key name")
	.option("-s, --scope <scope>", "Key scope (devpad|blog|media|pulse|all)", "devpad")
	.option("-p, --project <id>", "Scope this key to a single project (least privilege - omit for an all-projects key)")
	.option("-f, --format <format>", "Output format (json|table)", "json")
	.option("--json", "Print the full created key response as JSON (only JSON on stdout)", false)
	.option("--quiet", "Print only the created key's id", false)
	.action(async (options) => {
		const spinner = createSpinner("Creating API key...").start();
		try {
			const mode = created_output_mode(options);
			if (!mode.ok) throw new Error(mode.error);

			const client = getApiClient();
			const result = await client.auth.keys.create({
				name: options.name,
				scope: options.scope,
				project_id: options.project,
			});
			if (!result.ok) throw new Error(result.error.message);
			spinner.succeed("API key created - save the raw key now, it won't be shown again");
			if (mode.value === "quiet") {
				print_created("quiet", { id: result.value.key.key.id, object: result.value });
				return;
			}
			await formatOutput(result.value, mode.value === "json" ? "json" : options.format, created_key_row);
		} catch (error) {
			spinner.fail("Failed to create API key");
			handleError(error);
		}
	});

keysCmd
	.command("revoke <id>")
	.description("Revoke an API key")
	.action(async (id: string) => {
		const spinner = createSpinner("Revoking API key...").start();
		try {
			const client = getApiClient();
			const result = await client.auth.keys.revoke(id);
			if (!result.ok) throw new Error(result.error.message);
			spinner.succeed("API key revoked");
		} catch (error) {
			spinner.fail("Failed to revoke API key");
			handleError(error);
		}
	});

// User command group
const user = program.command("user").description("User preferences and history");

user
	.command("history")
	.description("Get user activity history")
	.option("-f, --format <format>", "Output format (json|table)", "json")
	.action(async (options) => {
		const spinner = createSpinner("Fetching user history...").start();
		try {
			const tool = getTool("devpad_user_history");
			if (!tool) throw new Error("Tool not found");

			const client = getApiClient();
			const result = await tool.execute(client, {});
			spinner.succeed("User history fetched");
			await formatOutput(result, options.format, history_row);
		} catch (error) {
			spinner.fail("Failed to fetch user history");
			handleError(error);
		}
	});

user
	.command("preferences")
	.description("Update user preferences")
	.requiredOption("-u, --user-id <id>", "User ID")
	.requiredOption("-v, --view <view>", "Task view preference (list|grid)")
	.action(async (options) => {
		const spinner = createSpinner("Updating preferences...").start();
		try {
			const tool = getTool("devpad_user_preferences");
			if (!tool) throw new Error("Tool not found");

			const client = getApiClient();
			await tool.execute(client, {
				id: options.userId,
				task_view: options.view,
			});
			spinner.succeed("Preferences updated");
		} catch (error) {
			spinner.fail("Failed to update preferences");
			handleError(error);
		}
	});

// v2.4 graph verbs — `ready` (top-level) + `tasks tree|near|claim|link|unlink|apply`.
register_graph_commands(program, tasks, getApiClient);

// v2.4 fold verification (task A5.3) — `admin verify-fold`.
register_admin_commands(program, getApiClient);

// v2.4 docs verbs (task A4.1) — `plans push|pull|versions|list`.
register_plans_commands(program, getApiClient);

// v2.4 signoff verbs (task A4.3) — `signoffs request|get|decide`.
register_signoff_commands(program, getApiClient);

// v2.4 interface report verbs (task A4.4) — `interface push|check`.
register_interface_commands(program, getApiClient);

// v2.4 reviews verb (task A4.6) — `reviews pending`.
register_reviews_commands(program, getApiClient);

// devpad-inbox (task 2.5, AD-14) — `upstream file`.
register_upstream_commands(program, getApiClient);

// devpad-inbox (task 3.2, AD-15) — `devpad login|logout` and the `inbox` group.
register_login_commands(program);

const inbox = program.command("inbox").description("Machine-side inbox: daemon, picker, digest");
register_inbox_commands(
	inbox,
	inbox_deps(() => getApiClient(), try_api_client, api_base_url()),
);

// Pipelines subcommand group — `init` is fully local (no API key);
// `artifacts upload` runs locally against the corpus backend;
// `run` / `approve` / `cancel` / `rollback` use the default API client.
register_pipelines_commands(program, () => getApiClient());

await program.parseAsync(process.argv);
