import { err, format_error, ok, type Result, try_catch_async } from "@f0rbit/corpus";
import { type ApiClient, getTool } from "@devpad/api";
import type { UpsertProjectInput } from "@devpad/schema/types";
import { created_output_mode, print_created } from "../output";
import { fail_with, log_diag, make_spinner } from "../printer";

type ClientFactory = () => ApiClient;

export type ProjectsCreateOptions = {
	name: string;
	description?: string;
	private?: boolean;
	public?: boolean;
	json?: boolean;
	quiet?: boolean;
	id?: string;
	projectId?: string;
	repoUrl?: string;
	spec?: string;
};

// Visibility maps from the mutually-exclusive `--private` / `--public` flags
// (both at once is rejected in `action_projects_create` before any API call);
// anything else stays omitted so the route/DB default (PRIVATE) applies.
// `--id` is the user-facing slug, stored as `project_id` — the tool slugifies
// the name when it is omitted.
export const build_projects_create_input = (options: ProjectsCreateOptions): UpsertProjectInput => ({
	name: options.name,
	description: options.description,
	visibility: options.public === true ? "PUBLIC" : options.private === true ? "PRIVATE" : undefined,
	project_id: options.projectId ?? options.id,
	repo_url: options.repoUrl,
	specification: options.spec,
});

export const validate_projects_create_options = (
	options: ProjectsCreateOptions,
): Result<ProjectsCreateOptions, string> =>
	options.private === true && options.public === true
		? err("options --private and --public are mutually exclusive")
		: ok(options);

type CreatedProject = { name: string; id: string; project_id: string };

const is_created_project = (value: unknown): value is CreatedProject =>
	typeof value === "object" && value !== null && "name" in value && "id" in value && "project_id" in value;

export const action_projects_create =
	(client_factory: ClientFactory) =>
	async (options: ProjectsCreateOptions): Promise<void> => {
		const mode_result = created_output_mode(options);
		if (!mode_result.ok) {
			log_diag(`error: ${mode_result.error}`);
			process.exit(1);
		}
		const valid = validate_projects_create_options(options);
		if (!valid.ok) {
			log_diag(`error: ${valid.error}`);
			process.exit(1);
		}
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
		print_created(mode_result.value, {
			id: created_result.value.id,
			object: created_result.value,
			details: [`project_id: ${created_result.value.project_id}`],
		});
	};
