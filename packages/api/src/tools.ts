import { CategoryCreateSchema, PostCreateSchema, PostListParamsSchema, PostUpdateSchema } from "@devpad/schema/blog";
import { RUN_STATUSES, STAGE_EVENT_KINDS } from "@devpad/schema/database/schema";
import { file_upstream_request } from "@devpad/schema/inbox";
import type { Project, UpsertProject, UpsertProjectInput } from "@devpad/schema/types";
import {
	advance_stage_request,
	apply_request,
	create_thread_request,
	decide_checkpoint_request,
	push_doc_request,
	push_interface_report_request,
	request_checkpoint_request,
	save_config_request,
	save_tags_request,
	slugify,
	upsert_goal,
	upsert_hook,
	upsert_milestone,
	upsert_project_input,
	upsert_task_link,
	upsert_todo,
} from "@devpad/schema/validation";
import { z } from "zod";
import type { ApiClient } from "./api-client";
import type { ApiResult } from "./result";

function unwrap<T>(result: ApiResult<T>): T {
	if (!result.ok) throw new Error(result.error.message);
	return result.value;
}

// Filter schemas that aren't in @devpad/schema yet
export const project_filters = z.object({
	private: z.boolean().optional().describe("Include private projects (default: true)"),
});

export const project_by_id_or_name = z
	.object({
		id: z.string().optional().describe("Project ID"),
		name: z.string().optional().describe("Project name"),
	})
	.refine((data) => data.id || data.name, {
		message: "Either 'id' or 'name' must be provided",
	});

export const task_filters = z.object({
	project_id: z.string().optional().describe("Filter by project ID"),
	tag_id: z.string().optional().describe("Filter by tag ID"),
});

export const task_by_id = z.object({
	id: z.string().describe("Task ID"),
});

export const milestone_filters = z.object({
	project_id: z.string().optional().describe("Filter by project ID"),
});

export const milestone_by_id = z.object({
	id: z.string().describe("Milestone ID"),
});

export const goal_by_id = z.object({
	id: z.string().describe("Goal ID"),
});

export const hook_filters = z.object({
	project_id: z.string().describe("Project ID to list hooks for"),
});

export const hook_by_id = z.object({
	id: z.string().describe("Hook ID"),
});

export const hook_deliveries_input = z.object({
	id: z.string().describe("Hook ID"),
	status: z
		.enum(["pending", "delivered", "failed_transient", "failed_permanent"])
		.optional()
		.describe("Filter by delivery status — use failed_permanent to see the DLQ"),
});

export const github_branches = z.object({
	owner: z.string().describe("Repository owner"),
	repo: z.string().describe("Repository name"),
});

// Tool metadata type. Every entry stores a differently-shaped `TInput`/`TOutput`
// pair, so the record necessarily erases them at rest — `define_tool` below is
// the single point where a concretely-typed entry gets erased into this shape,
// keeping every `execute` body itself fully typed against its own schema.
export type ToolDefinition = {
	name: string;
	description: string;
	inputSchema: z.ZodType<unknown, z.ZodTypeDef, unknown>;
	execute: (client: ApiClient, input: unknown) => Promise<unknown>;
};

// `z.ZodType<TInput>` only infers TInput against the schema's input-side shape
// (pre-`.default()`), not its true output — `S extends z.ZodTypeAny` + `z.infer<S>`
// mirrors how every schema's exported type alias (e.g. `UpsertProject`) is derived
// elsewhere, so `input` inside `execute` matches what the client methods expect.
const define_tool = <S extends z.ZodTypeAny>(def: {
	name: string;
	description: string;
	inputSchema: S;
	execute: (client: ApiClient, input: z.infer<S>) => Promise<unknown>;
}): ToolDefinition => def;

// Null-fills omitted nullable fields: `null` when creating (previous is
// null), the current project's values when updating — so a partial update
// through the tool can never wipe fields the caller didn't send. The HTTP
// route itself only accepts full bodies (`upsert_project` requires every
// nullable key), which is why the merge happens here, tool-side.
const fill_project_fields = (input: UpsertProjectInput, previous: Project | null): UpsertProject => ({
	...input,
	project_id: input.project_id ?? previous?.project_id ?? slugify(input.name),
	description: input.description ?? previous?.description ?? null,
	specification: input.specification ?? previous?.specification ?? null,
	repo_url: input.repo_url ?? previous?.repo_url ?? null,
	repo_id: input.repo_id ?? previous?.repo_id ?? null,
	icon_url: input.icon_url ?? previous?.icon_url ?? null,
	link_url: input.link_url ?? previous?.link_url ?? null,
	link_text: input.link_text ?? previous?.link_text ?? null,
	current_version: input.current_version ?? previous?.current_version ?? null,
	status: input.status ?? previous?.status,
	visibility: input.visibility ?? previous?.visibility,
	deleted: input.deleted ?? previous?.deleted ?? false,
});

// `devpad_projects_upsert` normaliser: `id` absent → create (project_id
// defaults to the slugified name); `id` present → update, merging omitted
// fields from the current project. An unknown id (404) is a create, and the
// server assigns the id; any other fetch failure fails loudly rather than
// null-filling a possibly-valid id.
export const normalise_project_upsert = async (
	client: ApiClient,
	input: UpsertProjectInput,
): Promise<UpsertProject> => {
	if (input.id === undefined || input.id === null) return fill_project_fields(input, null);

	const previous_result = await client.projects.getById(input.id);
	if (!previous_result.ok && previous_result.error.status_code === 404) return fill_project_fields(input, null);
	if (!previous_result.ok) {
		throw new Error(`cannot update project ${input.id}: ${previous_result.error.message}`);
	}
	return fill_project_fields(input, previous_result.value);
};

export const tools: Record<string, ToolDefinition> = {
	// Projects
	devpad_projects_list: define_tool({
		name: "devpad_projects_list",
		description: "List all projects (or only public ones)",
		inputSchema: project_filters,
		execute: async (client, input) => unwrap(await client.projects.list(input)),
	}),

	devpad_projects_get: define_tool({
		name: "devpad_projects_get",
		description: "Get project by ID or name",
		inputSchema: project_by_id_or_name,
		execute: async (client, input) => {
			if (input.id) return unwrap(await client.projects.getById(input.id));
			if (!input.name) throw new Error("either id or name must be provided");
			return unwrap(await client.projects.getByName(input.name));
		},
	}),

	devpad_projects_upsert: define_tool({
		name: "devpad_projects_upsert",
		description:
			"Create or update a project. Omit id to create: only name is required (project_id defaults to the slugified name, other fields default to null/DB defaults). Supply the id of an existing project to update it: omitted fields keep their current values (an unknown id creates a new project with a server-assigned id). Set deleted=true to delete. Returns 409 if entity is protected by user - pass force=true to override.",
		inputSchema: upsert_project_input,
		execute: async (client, input) =>
			unwrap(await client.projects.upsert(await normalise_project_upsert(client, input))),
	}),

	devpad_projects_config_save: define_tool({
		name: "devpad_projects_config_save",
		description: "Save project configuration",
		inputSchema: save_config_request,
		execute: async (client, input) => {
			unwrap(await client.projects.config.save(input));
			return { success: true };
		},
	}),

	// Tasks
	devpad_tasks_list: define_tool({
		name: "devpad_tasks_list",
		description:
			"List tasks, optionally filtered by project or tag. Each task carries `issue` (GitHub mirror, null when unmirrored) and `locked_fields` — when non-empty, title/description are owned by GitHub and edits return 409 github_owned.",
		inputSchema: task_filters,
		execute: async (client, input) => unwrap(await client.tasks.list(input)),
	}),

	devpad_tasks_get: define_tool({
		name: "devpad_tasks_get",
		description:
			"Get task by ID. Carries `issue` and `locked_fields` — when non-empty, title/description are owned by GitHub and edits return 409 github_owned.",
		inputSchema: task_by_id,
		execute: async (client, input) => unwrap(await client.tasks.find(input.id)),
	}),

	devpad_tasks_upsert: define_tool({
		name: "devpad_tasks_upsert",
		description:
			"Create or update a task (set deleted=true to delete). Returns 409 if entity is protected by user - pass force=true to override. If the task's `locked_fields` is non-empty it is mirrored from a GitHub issue: title/description are owned by upstream and every edit (with or without force) returns 409 github_owned — change them on GitHub instead. `summary` is one line, max 20 words (400 when longer); use `description` for anything longer.",
		inputSchema: upsert_todo,
		execute: async (client, input) => unwrap(await client.tasks.upsert(input)),
	}),

	devpad_tasks_save_tags: define_tool({
		name: "devpad_tasks_save_tags",
		description: "Save tags for tasks",
		inputSchema: save_tags_request,
		execute: async (client, input) => {
			unwrap(await client.tasks.saveTags(input));
			return { success: true };
		},
	}),

	// Milestones
	devpad_milestones_list: define_tool({
		name: "devpad_milestones_list",
		description: "List milestones for authenticated user or by project",
		inputSchema: milestone_filters,
		execute: async (client, input) =>
			unwrap(
				input.project_id ? await client.milestones.getByProject(input.project_id) : await client.milestones.list(),
			),
	}),

	devpad_milestones_get: define_tool({
		name: "devpad_milestones_get",
		description: "Get milestone by ID",
		inputSchema: milestone_by_id,
		execute: async (client, input) => unwrap(await client.milestones.find(input.id)),
	}),

	devpad_milestones_upsert: define_tool({
		name: "devpad_milestones_upsert",
		description:
			"Create or update a milestone. Returns 409 if entity is protected by user - pass force=true to override.",
		inputSchema: upsert_milestone,
		execute: async (client, input) =>
			unwrap(
				input.id
					? await client.milestones.update(input.id, {
							name: input.name,
							description: input.description,
							target_time: input.target_time,
							target_version: input.target_version,
							finished_at: input.finished_at,
						})
					: await client.milestones.create({
							project_id: input.project_id,
							name: input.name,
							description: input.description,
							target_time: input.target_time,
							target_version: input.target_version,
							finished_at: input.finished_at,
						}),
			),
	}),

	// Hooks (task A3.2) — project-scoped automation registry + delivery ledger
	devpad_hooks_list: define_tool({
		name: "devpad_hooks_list",
		description: "List hooks configured for a project",
		inputSchema: hook_filters,
		execute: async (client, input) => unwrap(await client.hooks.list(input.project_id)),
	}),

	devpad_hooks_upsert: define_tool({
		name: "devpad_hooks_upsert",
		description:
			"Create or update a hook (webhook/vault/pipeline action fired on matching task_event kinds). Pass 'id' to update.",
		inputSchema: upsert_hook,
		execute: async (client, input) => unwrap(await client.hooks.upsert(input)),
	}),

	devpad_hooks_delete: define_tool({
		name: "devpad_hooks_delete",
		description: "Delete a hook",
		inputSchema: hook_by_id,
		execute: async (client, input) => unwrap(await client.hooks.delete(input.id)),
	}),

	devpad_hooks_deliveries: define_tool({
		name: "devpad_hooks_deliveries",
		description:
			"List delivery attempts for a hook, optionally filtered by status (the DLQ is status=failed_permanent)",
		inputSchema: hook_deliveries_input,
		execute: async (client, input) => unwrap(await client.hooks.deliveries(input.id, input.status)),
	}),

	// Goals
	devpad_goals_list: define_tool({
		name: "devpad_goals_list",
		description: "List goals for authenticated user",
		inputSchema: z.object({}),
		execute: async (client) => unwrap(await client.goals.list()),
	}),

	devpad_goals_get: define_tool({
		name: "devpad_goals_get",
		description: "Get goal by ID",
		inputSchema: goal_by_id,
		execute: async (client, input) => unwrap(await client.goals.find(input.id)),
	}),

	devpad_goals_upsert: define_tool({
		name: "devpad_goals_upsert",
		description: "Create or update a goal. Returns 409 if entity is protected by user - pass force=true to override.",
		inputSchema: upsert_goal,
		execute: async (client, input) =>
			unwrap(
				input.id
					? await client.goals.update(input.id, {
							name: input.name,
							description: input.description,
							target_time: input.target_time,
							finished_at: input.finished_at,
						})
					: await client.goals.create({
							milestone_id: input.milestone_id,
							name: input.name,
							description: input.description,
							target_time: input.target_time,
							finished_at: input.finished_at,
						}),
			),
	}),

	// Tags
	devpad_tags_list: define_tool({
		name: "devpad_tags_list",
		description: "List tags for authenticated user",
		inputSchema: z.object({}),
		execute: async (client) => unwrap(await client.tags.list()),
	}),

	// GitHub integration
	devpad_github_repos: define_tool({
		name: "devpad_github_repos",
		description:
			"List the GitHub repositories of the GitHub App installations connected (claimed) by your devpad account, each with the project it is linked to (project_id, null = unlinked) and its open-issue count. Pass unmapped=true to list only repos without a project link. Repos come only from installations you connected via https://devpad.tools/account — an API key cannot connect a GitHub account.",
		inputSchema: z.object({
			unmapped: z.boolean().optional().describe("Only repos not linked to a devpad project"),
		}),
		execute: async (client, input) => {
			const installations = unwrap(await client.github.installations.list());
			const pages = await Promise.all(
				installations.map((installation) => client.github.installations.repos(installation.installation_id)),
			);
			const repos = pages.flatMap((page) => unwrap(page));
			return input.unmapped ? repos.filter((repo) => repo.project_id === null) : repos;
		},
	}),

	devpad_github_branches: define_tool({
		name: "devpad_github_branches",
		description: "List branches for a GitHub repository",
		inputSchema: github_branches,
		execute: async (client, input) => unwrap(await client.github.branches(input.owner, input.repo)),
	}),

	// Admin (task A5.3) — v2.4 fold dual-read verification
	devpad_admin_verify_fold: define_tool({
		name: "devpad_admin_verify_fold",
		description:
			"Compare the frozen milestone/goal tables against their task-row projections (the v2.4 fold) for the authenticated account and report any divergence",
		inputSchema: z.object({}),
		execute: async (client) => unwrap(await client.admin.verifyFold()),
	}),

	// Admin (B3, CSS-exfil fix) — repair docs pushed before the sanitizer scrubbed <style> blocks
	devpad_admin_reconcile_docs_css: define_tool({
		name: "devpad_admin_reconcile_docs_css",
		description:
			"Re-scrub CSS exfil vectors (@import, url()) out of every already-stored doc's <style> blocks for the authenticated account's own projects",
		inputSchema: z.object({}),
		execute: async (client) => unwrap(await client.admin.reconcileDocsCss()),
	}),

	// Additional project operations
	devpad_projects_delete: define_tool({
		name: "devpad_projects_delete",
		description: "Delete a project",
		inputSchema: z.object({
			id: z.string().describe("Project ID"),
		}),
		execute: async (client, input) => {
			const project = unwrap(await client.projects.find(input.id));
			if (!project) throw new Error(`Project ${input.id} not found`);
			unwrap(await client.projects.deleteProject(project));
			return { success: true };
		},
	}),

	devpad_projects_history: define_tool({
		name: "devpad_projects_history",
		description: "Get project history",
		inputSchema: z.object({
			project_id: z.string().describe("Project ID"),
		}),
		execute: async (client, input) => unwrap(await client.projects.history(input.project_id)),
	}),

	devpad_projects_specification: define_tool({
		name: "devpad_projects_specification",
		description: "Fetch project specification from GitHub",
		inputSchema: z.object({
			project_id: z.string().describe("Project ID"),
		}),
		execute: async (client, input) => unwrap(await client.projects.specification(input.project_id)),
	}),

	devpad_projects_config_load: define_tool({
		name: "devpad_projects_config_load",
		description: "Load project configuration",
		inputSchema: z.object({
			project_id: z.string().describe("Project ID"),
		}),
		execute: async (client, input) => unwrap(await client.projects.config.load(input.project_id)),
	}),

	// Additional milestone operations
	devpad_milestones_delete: define_tool({
		name: "devpad_milestones_delete",
		description: "Delete a milestone",
		inputSchema: z.object({
			id: z.string().describe("Milestone ID"),
		}),
		execute: async (client, input) => unwrap(await client.milestones.delete(input.id)),
	}),

	devpad_milestones_goals: define_tool({
		name: "devpad_milestones_goals",
		description: "Get goals for a milestone",
		inputSchema: z.object({
			id: z.string().describe("Milestone ID"),
		}),
		execute: async (client, input) => unwrap(await client.milestones.goals(input.id)),
	}),

	// Additional goal operations
	devpad_goals_delete: define_tool({
		name: "devpad_goals_delete",
		description: "Delete a goal",
		inputSchema: z.object({
			id: z.string().describe("Goal ID"),
		}),
		execute: async (client, input) => unwrap(await client.goals.delete(input.id)),
	}),

	// Additional task operations
	devpad_tasks_delete: define_tool({
		name: "devpad_tasks_delete",
		description: "Delete a task. Refused while it has live child tasks.",
		inputSchema: z.object({
			id: z.string().describe("Task ID"),
			force: z.boolean().optional().describe("Override protection on user-modified entities"),
		}),
		execute: async (client, input) => {
			unwrap(await client.tasks.deleteTask(input.id, { force: input.force }));
			return { success: true };
		},
	}),

	devpad_tasks_history: define_tool({
		name: "devpad_tasks_history",
		description: "Get task history",
		inputSchema: z.object({
			task_id: z.string().describe("Task ID"),
		}),
		execute: async (client, input) => unwrap(await client.tasks.history.get(input.task_id)),
	}),

	// Graph operations (v2.4)
	devpad_tasks_ready: define_tool({
		name: "devpad_tasks_ready",
		description:
			"List tasks ready to work: not completed, not blocked by an incomplete 'blocks' edge, no incomplete children, start_time null-or-passed. Each item carries `locked_fields` — never edit a non-empty task's title/description (GitHub owns them).",
		inputSchema: z.object({
			project_id: z.string().optional().describe("Filter by project ID"),
			limit: z.number().int().positive().optional().describe("Page size (default 20, max 100)"),
			cursor: z.string().optional().describe("Pagination cursor from a previous page's next_cursor"),
		}),
		execute: async (client, input) => unwrap(await client.tasks.ready(input)),
	}),

	devpad_tasks_tree: define_tool({
		name: "devpad_tasks_tree",
		description:
			"Get a task and its bounded descendant subtree. Each task carries `issue` and `locked_fields` — never edit a non-empty task's title/description (GitHub owns them).",
		inputSchema: z.object({
			id: z.string().describe("Task ID"),
			depth: z.number().int().positive().optional().describe("Max hops down (default/cap: GRAPH_DEPTH_CAP)"),
		}),
		execute: async (client, input) => unwrap(await client.tasks.tree(input.id, input.depth)),
	}),

	devpad_tasks_near: define_tool({
		name: "devpad_tasks_near",
		description:
			"Get the depth-2 link neighborhood around a task, including backlinks. Each task carries `issue` and `locked_fields` — never edit a non-empty task's title/description (GitHub owns them).",
		inputSchema: z.object({
			id: z.string().describe("Task ID"),
		}),
		execute: async (client, input) => unwrap(await client.tasks.near(input.id)),
	}),

	devpad_tasks_claim: define_tool({
		name: "devpad_tasks_claim",
		description:
			"Atomically claim a task for an agent (sets claimed_by + IN_PROGRESS); 409 if already claimed or stale base_rev",
		inputSchema: z.object({
			id: z.string().describe("Task ID"),
			actor: z.string().describe("Identifier for the claiming agent"),
			base_rev: z.number().int().describe("Expected current rev — optimistic concurrency guard"),
		}),
		execute: async (client, input) =>
			unwrap(await client.tasks.claim(input.id, { actor: input.actor, base_rev: input.base_rev })),
	}),

	devpad_tasks_done: define_tool({
		name: "devpad_tasks_done",
		description:
			"Complete a task through the single completion entrypoint (CompletionEngine). Returns { completed, bubbled, hooks_fired } — bubbled is the ordered chain of ancestors an auto_children cascade also completed. 409 on stale base_rev or if already completed. A task mirrored from a GitHub issue completes only when GitHub closes the issue — done returns 409 github_owned until then.",
		inputSchema: z.object({
			id: z.string().describe("Task ID"),
			base_rev: z.number().int().describe("Expected current rev — optimistic concurrency guard"),
		}),
		execute: async (client, input) => unwrap(await client.tasks.done(input.id, { base_rev: input.base_rev })),
	}),

	devpad_tasks_link: define_tool({
		name: "devpad_tasks_link",
		description:
			"Create a typed edge between two tasks (blocks | relates_to | references | discovered_from | tracks_metric)",
		inputSchema: upsert_task_link,
		execute: async (client, input) => unwrap(await client.tasks.link(input)),
	}),

	devpad_tasks_unlink: define_tool({
		name: "devpad_tasks_unlink",
		description: "Remove a typed edge by its own id",
		inputSchema: z.object({
			id: z.string().describe("task_link ID"),
		}),
		execute: async (client, input) => unwrap(await client.tasks.unlink(input.id)),
	}),

	devpad_tasks_advance_stage: define_tool({
		name: "devpad_tasks_advance_stage",
		description:
			"Advance a task's SDLC stage (ideate|plan|build|review|deploy|live). Gated hops (plan->build needs an approved plan checkpoint; review->deploy needs approved types + design when a design doc exists) 409 naming what's missing unless override:true, which always succeeds but is audited.",
		inputSchema: advance_stage_request.extend({ id: z.string().describe("Task ID") }),
		execute: async (client, input) => {
			const { id, ...rest } = input;
			return unwrap(await client.tasks.advanceStage(id, rest));
		},
	}),

	devpad_tasks_apply: define_tool({
		name: "devpad_tasks_apply",
		description:
			"Batch apply create/update/reparent/link/unlink/claim/complete ops atomically, with $0/$1… temp handles for subtree creation. Replaying the same idempotency_key returns the prior response verbatim. An update op touching `locked_fields` of a GitHub-mirrored task returns 409 github_owned — mirror changes come from the webhook, never edits. A create/update op `summary` is one line, max 20 words (400 when longer); use `description` for anything longer.",
		inputSchema: apply_request,
		execute: async (client, input) => unwrap(await client.tasks.apply(input)),
	}),

	// User operations
	devpad_user_me: define_tool({
		name: "devpad_user_me",
		description: "Get the authenticated user's identity (id, name, github_id, task_view)",
		inputSchema: z.object({}),
		execute: async (client) => unwrap(await client.user.me()),
	}),

	devpad_user_history: define_tool({
		name: "devpad_user_history",
		description: "Get user activity history",
		inputSchema: z.object({}),
		execute: async (client) => unwrap(await client.user.history()),
	}),

	devpad_user_preferences: define_tool({
		name: "devpad_user_preferences",
		description: "Update user preferences",
		inputSchema: z.object({
			id: z.string().describe("User ID"),
			task_view: z.enum(["list", "grid"]).describe("Task view preference"),
		}),
		execute: async (client, input) => unwrap(await client.user.preferences(input)),
	}),

	devpad_activity_ai: define_tool({
		name: "devpad_activity_ai",
		description: "Get AI activity feed - shows recent actions made via API/MCP grouped into sessions by time window",
		inputSchema: z.object({
			limit: z.number().optional().describe("Max sessions to return (default 20)"),
			since: z.string().optional().describe("Only show activity after this ISO date"),
		}),
		execute: async (client, input) => unwrap(await client.activity.ai(input)),
	}),

	devpad_blog_posts_list: define_tool({
		name: "devpad_blog_posts_list",
		description: "List blog posts with optional filters",
		inputSchema: PostListParamsSchema.partial(),
		execute: async (client, input) => unwrap(await client.blog.posts.list(input)),
	}),

	devpad_blog_posts_get: define_tool({
		name: "devpad_blog_posts_get",
		description: "Get a blog post by slug",
		inputSchema: z.object({
			slug: z.string().describe("Post slug"),
		}),
		execute: async (client, input) => unwrap(await client.blog.posts.getBySlug(input.slug)),
	}),

	devpad_blog_posts_create: define_tool({
		name: "devpad_blog_posts_create",
		description: "Create a new blog post",
		inputSchema: PostCreateSchema,
		execute: async (client, input) => unwrap(await client.blog.posts.create(input)),
	}),

	devpad_blog_posts_update: define_tool({
		name: "devpad_blog_posts_update",
		description: "Update a blog post by UUID",
		inputSchema: PostUpdateSchema.extend({ uuid: z.string().describe("Post UUID") }),
		execute: async (client, input) => {
			const { uuid, ...data } = input;
			return unwrap(await client.blog.posts.update(uuid, data));
		},
	}),

	devpad_blog_posts_delete: define_tool({
		name: "devpad_blog_posts_delete",
		description: "Delete a blog post by UUID",
		inputSchema: z.object({
			uuid: z.string().describe("Post UUID"),
		}),
		execute: async (client, input) => unwrap(await client.blog.posts.delete(input.uuid)),
	}),

	devpad_blog_tags_list: define_tool({
		name: "devpad_blog_tags_list",
		description: "List all blog tags with post counts",
		inputSchema: z.object({}),
		execute: async (client) => unwrap(await client.blog.tags.list()),
	}),

	devpad_blog_categories_tree: define_tool({
		name: "devpad_blog_categories_tree",
		description: "Get the blog category tree",
		inputSchema: z.object({}),
		execute: async (client) => unwrap(await client.blog.categories.tree()),
	}),

	devpad_blog_categories_create: define_tool({
		name: "devpad_blog_categories_create",
		description: "Create a blog category",
		inputSchema: CategoryCreateSchema,
		execute: async (client, input) => unwrap(await client.blog.categories.create(input)),
	}),

	devpad_blog_tokens_list: define_tool({
		name: "devpad_blog_tokens_list",
		description: "List blog access tokens",
		inputSchema: z.object({}),
		execute: async (client) => unwrap(await client.blog.tokens.list()),
	}),

	devpad_blog_tokens_create: define_tool({
		name: "devpad_blog_tokens_create",
		description: "Create a blog access token",
		inputSchema: z.object({
			name: z.string().describe("Token name"),
			note: z.string().optional().describe("Optional note"),
		}),
		execute: async (client, input) => unwrap(await client.blog.tokens.create(input)),
	}),

	devpad_media_profiles_list: define_tool({
		name: "devpad_media_profiles_list",
		description: "List media profiles",
		inputSchema: z.object({}),
		execute: async (client) => unwrap(await client.media.profiles.list()),
	}),

	devpad_media_profiles_create: define_tool({
		name: "devpad_media_profiles_create",
		description: "Create a media profile",
		inputSchema: z.object({
			name: z.string().describe("Profile name"),
			slug: z.string().describe("Profile slug"),
		}),
		execute: async (client, input) => unwrap(await client.media.profiles.create(input)),
	}),

	devpad_media_profiles_get: define_tool({
		name: "devpad_media_profiles_get",
		description: "Get a media profile by ID",
		inputSchema: z.object({
			id: z.string().describe("Profile ID"),
		}),
		execute: async (client, input) => unwrap(await client.media.profiles.get(input.id)),
	}),

	devpad_media_profiles_update: define_tool({
		name: "devpad_media_profiles_update",
		description: "Update a media profile by ID",
		inputSchema: z.object({
			id: z.string().describe("Profile ID"),
			name: z.string().optional().describe("Profile name"),
			slug: z.string().optional().describe("Profile slug"),
		}),
		execute: async (client, input) => {
			const { id, ...data } = input;
			return unwrap(await client.media.profiles.update(id, data));
		},
	}),

	devpad_media_profiles_delete: define_tool({
		name: "devpad_media_profiles_delete",
		description: "Delete a media profile by ID",
		inputSchema: z.object({
			id: z.string().describe("Profile ID"),
		}),
		execute: async (client, input) => unwrap(await client.media.profiles.delete(input.id)),
	}),

	devpad_media_connections_list: define_tool({
		name: "devpad_media_connections_list",
		description: "List connections for a media profile",
		inputSchema: z.object({
			profile_id: z.string().describe("Profile ID"),
		}),
		execute: async (client, input) => unwrap(await client.media.connections.list(input.profile_id)),
	}),

	devpad_media_connections_refresh: define_tool({
		name: "devpad_media_connections_refresh",
		description: "Refresh a media connection",
		inputSchema: z.object({
			account_id: z.string().describe("Account/connection ID"),
		}),
		execute: async (client, input) => unwrap(await client.media.connections.refresh(input.account_id)),
	}),

	devpad_media_timeline_get: define_tool({
		name: "devpad_media_timeline_get",
		description: "Get media timeline for a user",
		inputSchema: z.object({
			user_id: z.string().describe("User ID"),
			from: z.string().optional().describe("Start date (ISO string)"),
			to: z.string().optional().describe("End date (ISO string)"),
		}),
		execute: async (client, input) => {
			const { user_id, ...params } = input;
			return unwrap(await client.media.timeline.get(user_id, params));
		},
	}),

	// Pulse analytics tools
	devpad_pulse_summary: define_tool({
		name: "devpad_pulse_summary",
		description: "Get summary analytics for a project (pageviews, sessions, errors, latency)",
		inputSchema: z.object({
			project_id: z.string().describe("Project ID"),
			range: z.enum(["24h", "7d", "30d", "90d"]).describe("Time range"),
		}),
		execute: async (client, input) =>
			unwrap(await client.pulse.summary({ project_id: input.project_id, range: input.range })),
	}),

	devpad_pulse_events: define_tool({
		name: "devpad_pulse_events",
		description: "List events for a project with optional filtering",
		inputSchema: z.object({
			project_id: z.string().describe("Project ID"),
			name: z.string().optional().describe("Event name filter (pageview, error, log, etc)"),
			level: z.string().optional().describe("Log level filter (debug, info, warn, error, critical)"),
			ts_from: z.number().optional().describe("Start timestamp (unix ms)"),
			ts_to: z.number().optional().describe("End timestamp (unix ms)"),
			search: z.string().optional().describe("Search substring in event properties"),
			limit: z.number().optional().describe("Max events to return (max 500)"),
			cursor: z.string().optional().describe("Pagination cursor"),
		}),
		execute: async (client, input) => unwrap(await client.pulse.events(input)),
	}),

	devpad_pulse_errors: define_tool({
		name: "devpad_pulse_errors",
		description: "List error issues for a project, optionally grouped by fingerprint",
		inputSchema: z.object({
			project_id: z.string().describe("Project ID"),
			range: z.enum(["24h", "7d", "30d", "90d"]).describe("Time range"),
			group_by_fingerprint: z.boolean().optional().describe("Group by error fingerprint (true) or list all (false)"),
		}),
		execute: async (client, input) =>
			unwrap(
				await client.pulse.errors({
					project_id: input.project_id,
					range: input.range,
					group_by_fingerprint: input.group_by_fingerprint,
				}),
			),
	}),

	devpad_pulse_logs: define_tool({
		name: "devpad_pulse_logs",
		description: "List logs for a project with optional level and message filtering",
		inputSchema: z.object({
			project_id: z.string().describe("Project ID"),
			range: z.enum(["24h", "7d", "30d", "90d"]).describe("Time range"),
			level: z.string().optional().describe("Log level filter"),
			search: z.string().optional().describe("Search in log messages"),
		}),
		execute: async (client, input) => unwrap(await client.pulse.logs(input)),
	}),

	devpad_pulse_latency: define_tool({
		name: "devpad_pulse_latency",
		description: "Get request latency metrics (p50, p95, p99) for a project",
		inputSchema: z.object({
			project_id: z.string().describe("Project ID"),
			range: z.enum(["24h", "7d", "30d", "90d"]).describe("Time range"),
			route: z.string().optional().describe("Filter by HTTP route"),
			percentiles: z.array(z.number()).optional().describe("Percentiles to compute (default [50, 95, 99])"),
		}),
		execute: async (client, input) => unwrap(await client.pulse.latency(input)),
	}),

	devpad_alerts_list: define_tool({
		name: "devpad_alerts_list",
		description: "List notification subscriptions (alerts) for a project",
		inputSchema: z.object({
			project_id: z.string().describe("Project ID"),
		}),
		execute: async (client, input) => unwrap(await client.pulse.subs.list(input)),
	}),

	devpad_alerts_subscribe: define_tool({
		name: "devpad_alerts_subscribe",
		description: "Create a new notification subscription (alert) for events",
		inputSchema: z.object({
			project_id: z.string().describe("Project ID"),
			name: z.string().describe("Subscription name"),
			filter: z.record(z.any()).describe("Event filter (name, level, url_pattern, properties)"),
			channel: z.record(z.any()).describe("Notification channel (kind + config: discord, ntfy, email)"),
			cooldown_seconds: z.number().optional().describe("Cooldown between notifications (default 60)"),
		}),
		execute: async (client, input) => unwrap(await client.pulse.subs.create(input)),
	}),

	devpad_alerts_unsubscribe: define_tool({
		name: "devpad_alerts_unsubscribe",
		description: "Delete a notification subscription by ID",
		inputSchema: z.object({
			id: z.string().describe("Subscription ID"),
		}),
		execute: async (client, input) => unwrap(await client.pulse.subs.delete(input.id)),
	}),

	devpad_pulse_key_create: define_tool({
		name: "devpad_pulse_key_create",
		description: "Create a new ingest key for a project (returns plaintext once)",
		inputSchema: z.object({
			project_id: z.string().describe("Project ID"),
			name: z.string().optional().describe("Key name/label"),
			rate_limit_per_min: z.number().optional().describe("Rate limit in requests per minute (default 600)"),
		}),
		execute: async (client, input) => unwrap(await client.pulse.keys.create(input)),
	}),

	devpad_pipelines_list: define_tool({
		name: "devpad_pipelines_list",
		description: "List pipeline runs (newest first). Optionally filter by package and/or status; cap limit at 200.",
		inputSchema: z.object({
			package_id: z.string().optional().describe("Filter runs to a specific package"),
			status: z.enum(RUN_STATUSES).optional().describe("Filter by run status"),
			limit: z.number().int().positive().max(200).optional().describe("Max rows to return (default 50, cap 200)"),
		}),
		execute: async (client, input) => unwrap(await client.pipelines.list(input)),
	}),

	devpad_pipelines_get: define_tool({
		name: "devpad_pipelines_get",
		description: "Get a pipeline run by ID",
		inputSchema: z.object({
			run_id: z.string().describe("Pipeline run ID"),
		}),
		execute: async (client, input) => unwrap(await client.pipelines.get(input.run_id)),
	}),

	devpad_pipelines_dispatches: define_tool({
		name: "devpad_pipelines_dispatches",
		description:
			"List a pipeline run's dispatch ledger rows (external deploy mode #155): per-stage claim/dispatch status, error text, and requesting actor. Read-only.",
		inputSchema: z.object({
			run_id: z.string().describe("Pipeline run ID"),
		}),
		execute: async (client, input) => unwrap(await client.pipelines.dispatches(input.run_id)),
	}),

	devpad_pipelines_create: define_tool({
		name: "devpad_pipelines_create",
		description: "Create a new pipeline run",
		inputSchema: z.object({
			package_id: z.string().describe("Package ID"),
			version_set_id: z.string().describe("Version set ID to deploy"),
		}),
		execute: async (client, input) => unwrap(await client.pipelines.create(input)),
	}),

	devpad_pipelines_approve: define_tool({
		name: "devpad_pipelines_approve",
		description:
			"Approve or deny a stage in a pipeline run. Human-only: the actor is resolved from the caller's own authentication, and approvals are gated to signed-in humans in the devpad web UI — API-key/MCP callers receive 403 human_approval_required. Failures surface as typed errors, never thrown.",
		inputSchema: z.object({
			run_id: z.string().describe("Pipeline run ID"),
			stage_name: z.string().describe("Stage name to approve"),
			decision: z.enum(["approved", "denied"]).describe("Approval decision"),
			reason: z.string().optional().describe("Optional reason for the decision"),
		}),
		execute: async (client, input) => {
			unwrap(
				await client.pipelines.approve(input.run_id, {
					stage_name: input.stage_name,
					decision: input.decision,
					reason: input.reason,
				}),
			);
			return { success: true };
		},
	}),

	devpad_pipelines_cancel: define_tool({
		name: "devpad_pipelines_cancel",
		description: "Cancel a pipeline run",
		inputSchema: z.object({
			run_id: z.string().describe("Pipeline run ID"),
		}),
		execute: async (client, input) => {
			unwrap(await client.pipelines.cancel(input.run_id));
			return { success: true };
		},
	}),

	devpad_pipelines_rollback: define_tool({
		name: "devpad_pipelines_rollback",
		description: "Rollback a completed or failed pipeline run",
		inputSchema: z.object({
			run_id: z.string().describe("Pipeline run ID"),
		}),
		execute: async (client, input) => {
			unwrap(await client.pipelines.rollback(input.run_id));
			return { success: true };
		},
	}),

	devpad_pipelines_runs_events_ingest: define_tool({
		name: "devpad_pipelines_runs_events_ingest",
		description:
			'Ingest an external webhook event against an in-flight pipeline run. Idempotent on (idempotency_key, payload). Server-side stamps payload.source = "external".',
		inputSchema: z.object({
			run_id: z.string().describe("Pipeline run ID"),
			stage_name: z.string().min(1).describe("Stage the event is associated with"),
			kind: z.enum(STAGE_EVENT_KINDS).describe("Event kind from STAGE_EVENT_KINDS"),
			payload: z.unknown().optional().describe("Arbitrary JSON payload — server-side stamps source = external"),
			idempotency_key: z
				.string()
				.uuid()
				.describe("UUID idempotency key; reuse with the same payload returns duplicated:true"),
		}),
		execute: async (client, input) =>
			unwrap(
				await client.pipelines.events.ingest(input.run_id, {
					stage_name: input.stage_name,
					kind: input.kind,
					payload: input.payload,
					idempotency_key: input.idempotency_key,
				}),
			),
	}),

	devpad_pipelines_runs_events_list: define_tool({
		name: "devpad_pipelines_runs_events_list",
		description: "List stored stage events for a pipeline run, newest-first",
		inputSchema: z.object({
			run_id: z.string().describe("Pipeline run ID"),
		}),
		execute: async (client, input) => unwrap(await client.pipelines.events.list(input.run_id)),
	}),

	devpad_pipelines_grants_list: define_tool({
		name: "devpad_pipelines_grants_list",
		description: "List vault grants for a pipeline package",
		inputSchema: z.object({
			package_id: z.string().describe("Package ID to filter grants by"),
		}),
		execute: async (client, input) => unwrap(await client.pipelines.grants.list(input.package_id)),
	}),

	devpad_pipelines_grants_approve: define_tool({
		name: "devpad_pipelines_grants_approve",
		description:
			"Approve a pending vault grant request for a pipeline package. Human-only: requires a signed-in human deciding in the devpad web UI — API-key/MCP callers receive 403 human_approval_required.",
		inputSchema: z.object({
			grant_id: z.string().describe("Grant ID to approve"),
		}),
		execute: async (client, input) => unwrap(await client.pipelines.grants.approve(input.grant_id)),
	}),

	devpad_pipelines_grants_deny: define_tool({
		name: "devpad_pipelines_grants_deny",
		description:
			"Deny a pending vault grant request for a pipeline package. Human-only: requires a signed-in human deciding in the devpad web UI — API-key/MCP callers receive 403 human_approval_required.",
		inputSchema: z.object({
			grant_id: z.string().describe("Grant ID to deny"),
			reason: z.string().optional().describe("Optional reason for the denial"),
		}),
		execute: async (client, input) => unwrap(await client.pipelines.grants.deny(input.grant_id, input.reason)),
	}),

	devpad_pipelines_packages_list: define_tool({
		name: "devpad_pipelines_packages_list",
		description:
			"List pipeline packages. Optionally filter by linked devpad project_id; unlinked packages have project_id = null.",
		inputSchema: z.object({
			project_id: z.string().optional().describe("Filter packages by linked devpad project"),
			include_archived: z.boolean().optional().describe("Also list archived packages"),
		}),
		execute: async (client, input) => unwrap(await client.pipelines.packages.list(input)),
	}),

	devpad_pipelines_packages_get: define_tool({
		name: "devpad_pipelines_packages_get",
		description: "Get a pipeline package by ID",
		inputSchema: z.object({
			package_id: z.string().describe("Pipeline package ID"),
		}),
		execute: async (client, input) => unwrap(await client.pipelines.packages.get(input.package_id)),
	}),

	devpad_pipelines_packages_create: define_tool({
		name: "devpad_pipelines_packages_create",
		description:
			"Register a new pipeline-managed package. By convention `id` equals the package `name`. `project_id` optionally links the package to a devpad project.",
		inputSchema: z.object({
			id: z.string().describe("Canonical package ID (typically the same as name)"),
			name: z.string().describe("Package name"),
			owner_id: z.string().describe("User ID of the owner"),
			repo_url: z.string().optional().describe("Optional git repo URL"),
			project_id: z.string().optional().describe("Optional devpad project ID to link"),
			default_template_ref: z.string().optional().describe("Optional default pipeline template ref"),
		}),
		execute: async (client, input) => unwrap(await client.pipelines.packages.create(input)),
	}),

	devpad_pipelines_packages_update: define_tool({
		name: "devpad_pipelines_packages_update",
		description: "Partially update a pipeline package. Only the provided fields are touched.",
		inputSchema: z.object({
			id: z.string().describe("Pipeline package ID"),
			repo_url: z.string().nullable().optional(),
			project_id: z.string().nullable().optional(),
			default_template_ref: z.string().nullable().optional(),
			script_name_overrides: z.record(z.string(), z.string()).nullable().optional(),
		}),
		execute: async (client, input) => {
			const { id, ...patch } = input;
			return unwrap(await client.pipelines.packages.update(id, patch));
		},
	}),

	devpad_pipelines_packages_delete: define_tool({
		name: "devpad_pipelines_packages_delete",
		description:
			"Delete a pipeline package. Refuses with conflict if existing pipeline_run rows still reference the package.",
		inputSchema: z.object({
			id: z.string().describe("Pipeline package ID"),
		}),
		execute: async (client, input) => unwrap(await client.pipelines.packages.delete(input.id)),
	}),

	devpad_pipelines_analysis_templates_list: define_tool({
		name: "devpad_pipelines_analysis_templates_list",
		description:
			"List pipeline analysis templates for an owner. Each row encodes the threshold DSL + window referenced by analysis-gate evaluations.",
		inputSchema: z.object({
			owner_id: z.string().describe("Devpad user ID whose templates to list"),
		}),
		execute: async (client, input) => unwrap(await client.pipelines.analysis_templates.list(input)),
	}),

	devpad_pipelines_analysis_templates_get: define_tool({
		name: "devpad_pipelines_analysis_templates_get",
		description: "Get a single pipeline analysis template by id, scoped to its owner.",
		inputSchema: z.object({
			id: z.string().describe("Pipeline analysis template ID"),
			owner_id: z.string().describe("Owner ID (must match the template's owner)"),
		}),
		execute: async (client, input) =>
			unwrap(await client.pipelines.analysis_templates.get(input.id, { owner_id: input.owner_id })),
	}),

	devpad_pipelines_analysis_templates_create: define_tool({
		name: "devpad_pipelines_analysis_templates_create",
		description:
			'Create a new pipeline analysis template. `threshold_dsl` is a multi-line DSL: `metric_name OP value [: pending]` (OPs: > < >= <= =). Trailing ": pending" marks a breach as Pending rather than Fail. Server-side parse failure surfaces as `validation_error` with field=threshold_dsl. `window_ms` defaults to 600000 (10 min).',
		inputSchema: z.object({
			owner_id: z.string().describe("Devpad user ID who owns this template"),
			name: z.string().describe('Human-readable name (e.g. "default-analysis")'),
			threshold_dsl: z.string().describe("Multi-line threshold DSL"),
			query_dsl: z.unknown().optional().describe("Optional structured query DSL stored alongside thresholds"),
			window_ms: z.number().int().positive().optional().describe("Analysis window in milliseconds. Default: 600000"),
		}),
		execute: async (client, input) => unwrap(await client.pipelines.analysis_templates.create(input)),
	}),

	devpad_pipelines_analysis_templates_update: define_tool({
		name: "devpad_pipelines_analysis_templates_update",
		description:
			"Partially update a pipeline analysis template. Only the supplied fields are touched. Re-validates threshold_dsl when present.",
		inputSchema: z.object({
			id: z.string().describe("Pipeline analysis template ID"),
			owner_id: z.string().describe("Owner ID (must match the template's owner)"),
			name: z.string().optional(),
			threshold_dsl: z.string().optional(),
			query_dsl: z.unknown().optional(),
			window_ms: z.number().int().positive().optional(),
		}),
		execute: async (client, input) => {
			const { id, ...patch } = input;
			return unwrap(await client.pipelines.analysis_templates.update(id, patch));
		},
	}),

	devpad_pipelines_analysis_templates_delete: define_tool({
		name: "devpad_pipelines_analysis_templates_delete",
		description:
			"Hard-delete a pipeline analysis template. Does NOT consult pipeline_run.resolved_gates — runs snapshot their gate template at resolve-time, so deletion never orphans in-flight runs.",
		inputSchema: z.object({
			id: z.string().describe("Pipeline analysis template ID"),
			owner_id: z.string().describe("Owner ID (must match the template's owner)"),
		}),
		execute: async (client, input) =>
			unwrap(await client.pipelines.analysis_templates.delete(input.id, { owner_id: input.owner_id })),
	}),

	devpad_pipelines_oidc_trust_list: define_tool({
		name: "devpad_pipelines_oidc_trust_list",
		description:
			"List GitHub Actions OIDC trust policies for an owner. Returned ordered by created_at DESC, id ASC to match the orchestrator's trust-matcher resolution order.",
		inputSchema: z.object({
			owner_id: z.string().describe("User ID whose trust policies to list"),
		}),
		execute: async (client, input) => unwrap(await client.pipelines.oidc_trust.list(input)),
	}),

	devpad_pipelines_oidc_trust_create: define_tool({
		name: "devpad_pipelines_oidc_trust_create",
		description:
			'Create a GitHub Actions OIDC trust policy. Authorises CI in repos owned by `github_owner` (filtered by `repo_pattern` and optional ref/environment lists) to mint orchestrator session tokens. Defaults: repo_pattern="*", allowed_actions=["artifacts:upload","runs:start"], session_ttl_seconds=900.',
		inputSchema: z.object({
			owner_id: z.string().describe("Devpad user ID who owns this policy"),
			github_owner: z.string().describe('GitHub `repository_owner` claim to trust (e.g. "f0rbit")'),
			expected_audience: z.string().describe("Required `aud` claim on the OIDC token — typically the orchestrator URL"),
			repo_pattern: z
				.string()
				.optional()
				.describe('Glob matched against the repo name ("*" matches all). Default: "*"'),
			allowed_refs: z
				.array(z.string())
				.optional()
				.describe('Allowed Git refs (e.g. ["refs/heads/main"]). Empty/omitted = any ref'),
			allowed_environments: z.array(z.string()).optional().describe("Allowed GitHub environments. Empty/omitted = any"),
			allowed_actions: z
				.array(z.string())
				.optional()
				.describe('Scope strings granted to session tokens. Default: ["artifacts:upload","runs:start"]'),
			session_ttl_seconds: z.number().int().positive().optional().describe("Session token TTL. Default: 900 (15 min)"),
		}),
		execute: async (client, input) => unwrap(await client.pipelines.oidc_trust.create(input)),
	}),

	devpad_pipelines_oidc_trust_update: define_tool({
		name: "devpad_pipelines_oidc_trust_update",
		description:
			"Partially update a GitHub Actions OIDC trust policy. Only the supplied fields are touched; validation runs server-side against the merged record.",
		inputSchema: z.object({
			id: z.string().describe("Trust policy ID"),
			owner_id: z.string().describe("Owner ID (must match the policy's owner)"),
			github_owner: z.string().optional(),
			expected_audience: z.string().optional(),
			repo_pattern: z.string().optional(),
			allowed_refs: z.array(z.string()).optional(),
			allowed_environments: z.array(z.string()).optional(),
			allowed_actions: z.array(z.string()).optional(),
			session_ttl_seconds: z.number().int().positive().optional(),
		}),
		execute: async (client, input) => {
			const { id, ...patch } = input;
			return unwrap(await client.pipelines.oidc_trust.update(id, patch));
		},
	}),

	devpad_pipelines_oidc_trust_delete: define_tool({
		name: "devpad_pipelines_oidc_trust_delete",
		description:
			"Soft-delete a GitHub Actions OIDC trust policy. The row is preserved for audit; the matcher and list operations skip soft-deleted rows.",
		inputSchema: z.object({
			id: z.string().describe("Trust policy ID"),
			owner_id: z.string().describe("Owner ID (must match the policy's owner)"),
		}),
		execute: async (client, input) =>
			unwrap(await client.pipelines.oidc_trust.delete(input.id, { owner_id: input.owner_id })),
	}),

	// Docs (v2.4, task A4.1) — corpus-backed doc store
	devpad_docs_list: define_tool({
		name: "devpad_docs_list",
		description: "List documents for a project (optionally filtered to one task)",
		inputSchema: z.object({
			project_id: z.string().describe("Project ID"),
			task_id: z.string().optional().describe("Filter to documents attached to this task"),
		}),
		execute: async (client, input) => unwrap(await client.docs.list(input)),
	}),

	devpad_docs_push: define_tool({
		name: "devpad_docs_push",
		description:
			"Push HTML content as a new document (omit document_id) or a new version on an existing one. HTML is sanitized server-side before storage — script/iframe/object/embed/form, event handlers, and javascript:/data: URLs never survive.",
		inputSchema: push_doc_request,
		execute: async (client, input) => unwrap(await client.docs.push(input)),
	}),

	devpad_docs_pull: define_tool({
		name: "devpad_docs_pull",
		description: "Pull a document's content at a specific version (default: head)",
		inputSchema: z.object({
			id: z.string().describe("Document ID"),
			version: z.string().optional().describe("Corpus version — defaults to head"),
		}),
		execute: async (client, input) => unwrap(await client.docs.pull(input.id, input.version)),
	}),

	devpad_docs_versions: define_tool({
		name: "devpad_docs_versions",
		description: "Full version history for a document, newest first (the lineage walk)",
		inputSchema: z.object({
			id: z.string().describe("Document ID"),
		}),
		execute: async (client, input) => unwrap(await client.docs.versions(input.id)),
	}),

	// Annotation engine (v2.4, task A4.2) — markers-in-doc threads
	devpad_annotations_create: define_tool({
		name: "devpad_annotations_create",
		description:
			"Open a new annotation thread on a document, anchored to an exact quote (with prefix/suffix context + char offsets for re-anchoring across edits)",
		inputSchema: create_thread_request.extend({ document_id: z.string().describe("Document ID") }),
		execute: async (client, input) => {
			const { document_id, ...rest } = input;
			return unwrap(await client.docs.createThread(document_id, rest));
		},
	}),

	devpad_annotations_reply: define_tool({
		name: "devpad_annotations_reply",
		description: "Reply to an existing annotation thread",
		inputSchema: z.object({
			document_id: z.string().describe("Document ID"),
			thread_id: z.string().describe("Thread ID (from the marker JSON, not the document ID)"),
			body: z.string().min(1).describe("Reply text"),
		}),
		execute: async (client, input) =>
			unwrap(await client.docs.replyThread(input.document_id, input.thread_id, input.body)),
	}),

	devpad_annotations_resolve: define_tool({
		name: "devpad_annotations_resolve",
		description: "Mark an annotation thread resolved",
		inputSchema: z.object({
			document_id: z.string().describe("Document ID"),
			thread_id: z.string().describe("Thread ID"),
		}),
		execute: async (client, input) => unwrap(await client.docs.resolveThread(input.document_id, input.thread_id)),
	}),

	devpad_annotations_toggle_blocking: define_tool({
		name: "devpad_annotations_toggle_blocking",
		description: "Toggle whether an annotation thread blocks approval",
		inputSchema: z.object({
			document_id: z.string().describe("Document ID"),
			thread_id: z.string().describe("Thread ID"),
			blocking: z.boolean(),
		}),
		execute: async (client, input) =>
			unwrap(await client.docs.toggleBlocking(input.document_id, input.thread_id, input.blocking)),
	}),

	devpad_interface_push: define_tool({
		name: "devpad_interface_push",
		description:
			"Push already-normalized declaration text as a new interface-doc version. The server independently recomputes additive-vs-breaking against its own stored previous content and auto-approves additive diffs against an approved base.",
		inputSchema: push_interface_report_request,
		execute: async (client, input) => unwrap(await client.docs.pushInterfaceReport(input)),
	}),

	devpad_interface_status: define_tool({
		name: "devpad_interface_status",
		description:
			"Get the approved/auto content_hash for an interface doc, for a client-side hash comparison (the `check` verb)",
		inputSchema: z.object({
			project_id: z.string().describe("Project ID"),
			task_id: z.string().optional().describe("Task ID"),
			title: z.string().describe("The interface document's title (package name)"),
		}),
		execute: async (client, input) => unwrap(await client.docs.interfaceStatus(input)),
	}),

	devpad_reviews_pending: define_tool({
		name: "devpad_reviews_pending",
		description:
			"The human's queue — one typed aggregate across pending signoff checkpoints, open blocking annotation threads, pending pipeline manual gates, and pending scanner diffs, scoped to the authenticated user",
		inputSchema: z.object({}),
		execute: async (client) => unwrap(await client.reviews.pending()),
	}),

	devpad_annotations_unresolved: define_tool({
		name: "devpad_annotations_unresolved",
		description: "List pending annotation threads (anything not resolved) for a project or a specific document",
		inputSchema: z.object({
			project_id: z.string().optional().describe("Project ID"),
			document_id: z.string().optional().describe("Document ID"),
		}),
		execute: async (client, input) => unwrap(await client.docs.unresolved(input)),
	}),

	// Signoffs (v2.4, task A4.3) — generalized human-approval ledger
	devpad_signoffs_request: define_tool({
		name: "devpad_signoffs_request",
		description:
			"Request a human signoff checkpoint — creates a pending approval node that blocks the named downstream tasks until decided",
		inputSchema: request_checkpoint_request,
		execute: async (client, input) => unwrap(await client.signoffs.request(input)),
	}),

	devpad_signoffs_get: define_tool({
		name: "devpad_signoffs_get",
		description: "Get a signoff checkpoint's current state",
		inputSchema: z.object({ id: z.string().describe("Signoff ID") }),
		execute: async (client, input) => unwrap(await client.signoffs.find(input.id)),
	}),

	devpad_signoffs_decide: define_tool({
		name: "devpad_signoffs_decide",
		description:
			"Decide a signoff checkpoint (approved | changes_requested). Human-only — an api-channel key gets 403. Approving a doc_version subject is vetoed by any open blocking annotation thread.",
		inputSchema: decide_checkpoint_request.extend({ id: z.string().describe("Signoff ID") }),
		execute: async (client, input) => {
			const { id, ...rest } = input;
			return unwrap(await client.signoffs.decide(id, rest));
		},
	}),

	// devpad-inbox (task 2.5, AD-14) — upstream filing through the caller's
	// installed GitHub App. Agents must PREFER this over `gh issue create`:
	// the whole point is the mirror + blocking edge back on the current task.
	devpad_upstream_file: define_tool({
		name: "devpad_upstream_file",
		description:
			"PREFER this over `gh issue create` whenever finishing the user's task needs a change in ANOTHER repository (bug fix, dependency upgrade, missing feature in a repo this task doesn't own): it dedupes against that repo's open upstream work, files the issue through the user's installed GitHub App (author is the App bot, with a footer naming the filing task), mirrors it into devpad, and BLOCKS your current task with it — so the task stays visibly waiting on the upstream fix and gh-created issues never do. " +
			"target_repo (owner/name) must be in the caller's installed App — anything else is repo_not_installed with an install_url to give the human. " +
			"consumer names what this upstream work blocks: task_id (your current task — usually this), project_id, or repo (owner/name of the filing project). " +
			"complete_on: 'closed' (default) completes the mirror when the issue closes; use 'released' ONLY for library dependencies that ship via GitHub releases. " +
			"needs_human {title, instructions} adds a separate human-blocker task (e.g. 'review the upstream patch once merged'). " +
			"attach_to {repo, number} files NOTHING — it links the consumer to an existing upstream issue. " +
			"force_new files even when duplicates are found. " +
			"A `{kind:'duplicates'}` answer created nothing: re-run with attach_to set to the best candidate's repo#number, or force_new when every candidate is genuinely different.",
		inputSchema: file_upstream_request,
		execute: async (client, input) => unwrap(await client.issues.fileUpstream(input)),
	}),

	// devpad-inbox (task 3.1, AD-11) — the personal inbox. `list` is what the
	// agent reads to know what changed for its human; `dismiss` hides an
	// item by its stable key (idempotent).
	devpad_inbox_list: define_tool({
		name: "devpad_inbox_list",
		description:
			"The user's inbox — what changed for THEM since the last poll: tasks unblocked by a completed blocker, upstream issues opened/reopened on mirrored repos, tasks waiting on the human (kind:human), completions shipped via a GitHub release, and installed repos with open issues not mapped to any project yet. " +
			"Pass the `cursor` you received last time for a delta; omit it for the full current set (the answer says which via `reset`, and you MUST store the returned `cursor` either way). " +
			"`reviews` is everything else waiting on the human right now (deploy approvals, sign-offs, blocking doc comments, scan reviews), always the full set. These are for the human to decide on the web page at `path`: report them, and never act on or dismiss them yourself. " +
			"Each item carries a stable `key` — pass it to devpad_inbox_dismiss to hide it permanently.",
		inputSchema: z.object({
			cursor: z
				.number()
				.int()
				.nonnegative()
				.optional()
				.describe("High-water task_event id from the previous poll; omit for a full (reset) page"),
		}),
		execute: async (client, input) => unwrap(await client.inbox.list(input.cursor ?? null)),
	}),

	devpad_inbox_digest: define_tool({
		name: "devpad_inbox_digest",
		description:
			"The digest view of the user's inbox, grouped: unblocked tasks, tasks waiting on the human, mirrored issues closed but still waiting on a release (complete_on: released), tasks stale for 7+ days with no activity or claim, installed repos with open issues not mapped to a project, and `reviews` (decisions only the human can make on the web page at `path`; report them, never act on them). Read-only — use devpad_inbox_list + devpad_inbox_dismiss to work the queue item by item.",
		inputSchema: z.object({}),
		execute: async (client) => unwrap(await client.inbox.digest()),
	}),

	devpad_inbox_dismiss: define_tool({
		name: "devpad_inbox_dismiss",
		description:
			"Permanently hide an inbox item by its stable `key` (e.g. 'unblocked:task_x', 'unmapped_repo:7901'). Idempotent — the same key can be dismissed twice; the answer is always { ok: true, key }.",
		inputSchema: z.object({
			key: z.string().min(1).describe("The item's stable key, verbatim from devpad_inbox_list"),
		}),
		execute: async (client, input) => unwrap(await client.inbox.dismiss(input.key)),
	}),
};

// Get all tool names
export const toolNames = Object.keys(tools);

// Get tool by name
export function getTool(name: string): ToolDefinition | undefined {
	return tools[name];
}
