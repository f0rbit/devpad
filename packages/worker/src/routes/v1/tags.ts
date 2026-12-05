import { tags } from "@devpad/core/services";
import { Hono } from "hono";
import type { AppContext } from "../../bindings.js";
import { requireAuth } from "../../middleware/auth.js";
import { is_project_scope_denied, project_scope_of } from "../../middleware/scope-guard.js";

const app = new Hono<AppContext>();

app.get("/", requireAuth, async (c) => {
	const db = c.get("db");
	const auth_user = c.get("user");
	if (!auth_user) return c.json({ error: "Unauthorized" }, 401);

	// Tags are user-level rows with no project linkage — a scoped principal
	// (project-scoped API key / `check` principal) has no project to match,
	// so the list fails closed (task 3.4b).
	if (is_project_scope_denied(project_scope_of(c), null)) {
		c.get("log")?.warning("tags_scope_denied", { user_id: auth_user.id });
		return c.json({ error: "Not found" }, 404);
	}

	const result = await tags.getActiveUserTags(db, auth_user.id);
	if (!result.ok) return c.json({ error: result.error.kind }, 500);
	return c.json(result.value);
});

export default app;
