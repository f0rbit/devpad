import type { ApiClient } from "@devpad/api";
import type { ApiResultError } from "@devpad/api";
import { getServerApiClient } from "@devpad/core/ui/api-client";
import type { Project } from "@devpad/schema";
import { slug_redirect } from "./project-redirect";

/**
 * An upstream failure as the page's response: a null-body error signal the
 * middleware renders as the styled error page with this exact status
 * (`utils/error-page.ts`). Errors without an HTTP status (network failures)
 * answer 502 — never the implicit 200 an undefined status gives a
 * `Response`, and never the raw error code as the body.
 */
export function rethrow(error: ApiResultError) {
	return new Response(null, { status: error.status_code ?? 502, statusText: error.code });
}

type ProjectGuardOk = {
	client: ApiClient;
	project: Project;
	user: { id: string; github_id: number; name: string; task_view: "list" | "grid" };
};

export async function getProject(astro: {
	params: Record<string, string | undefined>;
	locals: App.Locals;
	url: URL;
}): Promise<ProjectGuardOk | Response> {
	const { project_id } = astro.params;
	if (!project_id) return new Response(null, { status: 404, statusText: "Project not found" });

	const user = astro.locals.user;
	if (!user) return new Response(null, { status: 401, statusText: "Unauthorized" });

	const client = getServerApiClient(astro.locals);
	const result = await client.projects.getByName(project_id);
	if (!result.ok) {
		const moved =
			result.error.status_code === 404
				? await slug_redirect(client, { project_id, user_id: user.id, url: astro.url })
				: null;
		return moved ?? rethrow(result.error);
	}

	const project = result.value;
	if (project.owner_id !== user.id) return new Response(null, { status: 403, statusText: "Access denied" });

	return { client, project, user };
}
