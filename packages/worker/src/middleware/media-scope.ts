import { createMiddleware } from "hono/factory";
import type { AppContext, AuthChannel } from "../bindings.js";

/** API-key scopes that may touch media routes. */
export const MEDIA_KEY_SCOPES: readonly string[] = ["all", "media"];

export type MediaScopeDenial = "scope" | "project_scoped";

/**
 * Pure media scope rule. Only the API-key channel is constrained: its scope
 * must be `all` or `media`, and a project-scoped key is denied outright
 * (media has no project, so it fails closed). Cookie sessions pass; the
 * `check` channel is constrained by check-principal before routing.
 */
export const media_scope_denial = (
	channel: AuthChannel,
	scope: string | null,
	project_id: string | null,
): MediaScopeDenial | null => {
	if (channel !== "api") return null;
	if (project_id !== null) return "project_scoped";
	if (scope === null || !MEDIA_KEY_SCOPES.includes(scope)) return "scope";
	return null;
};

export const media_scope_guard = createMiddleware<AppContext>(async (c, next) => {
	const denial = media_scope_denial(c.get("auth_channel"), c.get("api_key_scope"), c.get("api_key_project_id"));
	if (denial === null) return next();

	c.get("log")?.warning("media_scope_denied", { path: c.req.path, reason: denial });
	return c.json(
		{
			error: "Forbidden",
			message:
				denial === "project_scoped"
					? "Project-scoped API keys cannot access media"
					: "API key scope does not include media",
		},
		403,
	);
});
