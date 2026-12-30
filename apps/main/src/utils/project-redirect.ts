import type { ApiClient } from "@devpad/api";

export type ProjectById = { projects: Pick<ApiClient["projects"], "getById"> };

export type MovedProject = { project_id: string; user_id: string; url: URL };

/**
 * Links sent before pages were addressed by slug (notifications, the inbox
 * state file) carry the project row id. For the caller's own live project this
 * answers with the same URL under the slug; anything else is `null`, so the
 * caller's not-found answer stays and existence is never revealed.
 */
export async function slug_redirect(client: ProjectById, moved: MovedProject): Promise<Response | null> {
	if (!moved.project_id.startsWith("project_")) return null;

	const result = await client.projects.getById(moved.project_id);
	if (!result.ok) return null;

	const project = result.value;
	if (project.owner_id !== moved.user_id || project.deleted || project.visibility === "DELETED") return null;
	// A slug equal to its row id is already the URL; redirecting would loop.
	if (project.project_id === moved.project_id) return null;

	const segments = moved.url.pathname.split("/");
	segments[2] = encodeURIComponent(project.project_id);
	return new Response(null, { status: 302, headers: { Location: `${segments.join("/")}${moved.url.search}` } });
}
