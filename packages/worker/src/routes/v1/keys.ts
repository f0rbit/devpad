import { keys } from "@devpad/core/auth";
import { projects } from "@devpad/core/services";
import { Hono } from "hono";
import { z } from "zod";
import type { AppContext } from "../../bindings.js";
import { requireAuth } from "../../middleware/auth.js";
import {
	filter_to_scope,
	is_project_scope_denied,
	mint_scope_denial,
	mintScopeDeniedResponse,
	project_scope_of,
	projectScopeDeniedResponse,
	require_key_scope,
} from "../../middleware/scope-guard.js";

const app = new Hono<AppContext>();

const create_key_schema = z.object({
	name: z.string().min(1).max(100).optional(),
	scope: z.enum(["devpad", "blog", "media", "pulse", "all"]).optional(),
	project_id: z.string().optional(),
});

const require_key_admin = require_key_scope(["devpad", "all"]);

app.get("/", requireAuth, require_key_admin, async (c) => {
	const db = c.get("db");
	const auth_user = c.get("user");
	if (!auth_user) return c.json({ error: "Unauthorized" }, 401);

	const result = await keys.getAPIKeys(db, auth_user.id);
	if (!result.ok) return c.json({ error: "Failed to fetch API keys" }, 500);
	return c.json(filter_to_scope(project_scope_of(c), result.value, (key) => key.project_id));
});

app.post("/", requireAuth, async (c) => {
	const db = c.get("db");
	const auth_user = c.get("user");
	if (!auth_user) return c.json({ error: "Unauthorized" }, 401);

	const body = await c.req.json();
	const parsed = create_key_schema.safeParse(body);
	if (!parsed.success) return c.json({ error: "Invalid request body", details: parsed.error.issues }, 400);

	if (parsed.data.project_id) {
		const project_result = await projects.getProjectById(db, parsed.data.project_id);
		if (!project_result.ok || project_result.value.owner_id !== auth_user.id) {
			return c.json({ error: "Project not found" }, 404);
		}
	}

	// A project-scoped key may only mint keys scoped to the SAME project — an
	// unscoped or cross-project mint would defeat the scope entirely.
	if (is_project_scope_denied(project_scope_of(c), parsed.data.project_id ?? null))
		return projectScopeDeniedResponse(c);

	const requested = parsed.data.scope ?? "devpad";
	if (mint_scope_denial(c.get("auth_channel"), c.get("api_key_scope"), requested)) return mintScopeDeniedResponse(c);

	const result = await keys.createApiKey(db, auth_user.id, requested, parsed.data.name, parsed.data.project_id);
	if (!result.ok) return c.json({ error: "Failed to create API key" }, 500);

	c.get("log")?.info("api_key_minted", {
		user_id: auth_user.id,
		scope: requested,
		project_id: parsed.data.project_id ?? null,
	});
	return c.json({ message: "API key created successfully", key: result.value });
});

app.delete("/:key_id", requireAuth, require_key_admin, async (c) => {
	const db = c.get("db");
	const auth_user = c.get("user");
	if (!auth_user) return c.json({ error: "Unauthorized" }, 401);
	const key_id = c.req.param("key_id");

	if (!key_id) return c.json({ error: "Key ID required" }, 400);

	// A project-scoped key may only revoke keys scoped to its own project (itself
	// included). Unscoped keys and foreign keys are 403 — same split as writes.
	const scope = project_scope_of(c);
	if (scope) {
		const owned = await keys.getAPIKeys(db, auth_user.id);
		if (!owned.ok) return c.json({ error: "Failed to delete API key" }, 500);
		const target = owned.value.find((key) => key.id === key_id);
		if (target && is_project_scope_denied(scope, target.project_id)) return projectScopeDeniedResponse(c);
	}

	const result = await keys.deleteApiKey(db, key_id, auth_user.id);
	if (!result.ok) {
		if (result.error.kind === "not_found") return c.json({ error: "API key not found" }, 404);
		return c.json({ error: "Failed to delete API key" }, 500);
	}

	c.get("log")?.info("api_key_revoked", { user_id: auth_user.id });
	return c.json({ message: "API key deleted successfully", success: true });
});

export default app;
