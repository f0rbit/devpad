import { format_error, try_catch_async } from "@f0rbit/corpus";
import { type ApiClient, getTool } from "@devpad/api";
import type { UpsertProjectInput } from "@devpad/schema/types";
import chalk from "chalk";
import { fail_with, make_spinner } from "../printer";

type ClientFactory = () => ApiClient;

export type ProjectsCreateOptions = {
	name: string;
	description?: string;
	private?: boolean;
	id?: string;
};

// `--private` maps onto the visibility enum; anything else stays omitted so
// the route/DB default (PRIVATE) applies. `--id` is the user-facing slug,
// stored as `project_id` — the tool slugifies the name when it is omitted.
export const build_projects_create_input = (options: ProjectsCreateOptions): UpsertProjectInput => ({
	name: options.name,
	description: options.description,
	visibility: options.private === true ? "PRIVATE" : undefined,
	project_id: options.id,
});

type CreatedProject = { name: string; id: string; project_id: string };

const is_created_project = (value: unknown): value is CreatedProject =>
	typeof value === "object" && value !== null && "name" in value && "id" in value && "project_id" in value;

export const action_projects_create =
	(client_factory: ClientFactory) =>
	async (options: ProjectsCreateOptions): Promise<void> => {
		const spinner = make_spinner("Creating project...").start();
		const client = client_factory();
		const tool = getTool("devpad_projects_upsert");
		if (tool === undefined) return fail_with(spinner, "tool devpad_projects_upsert not found");

		const created_result = await try_catch_async(
			() => tool.execute(client, build_projects_create_input(options)),
			(e: unknown) => e,
		);
		if (!created_result.ok) return fail_with(spinner, format_error(created_result.error));
		if (!is_created_project(created_result.value)) {
			return fail_with(spinner, "unexpected response from devpad_projects_upsert");
		}
		spinner.succeed("Project created");
		console.log(chalk.green(`ID: ${created_result.value.id}`));
		console.log(chalk.green(`project_id: ${created_result.value.project_id}`));
	};
