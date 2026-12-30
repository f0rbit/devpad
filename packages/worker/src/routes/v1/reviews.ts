import { docs, pipelines } from "@devpad/core/services";
import { Hono } from "hono";
import type { AppContext } from "../../bindings.js";
import { requireAuth } from "../../middleware/auth.js";
import { filter_to_scope, project_scope_of } from "../../middleware/scope-guard.js";

const app = new Hono<AppContext>();

/**
 * v2.4 (task A4.6) — the human's queue, one typed aggregate across every
 * "needs a human" source. Ownership is applied by each source query; the
 * project scope guard (phase 3, task 3.4b) then narrows the aggregate — a
 * scoped API key sees only its own project's items (items with a null
 * project_id are out of every non-null scope and drop out too).
 */
app.get("/pending", requireAuth, async (c) => {
	const db = c.get("db");
	const auth_user = c.get("user");
	if (!auth_user) return c.json({ error: "Unauthorized" }, 401);

	const operators = pipelines.parse_operator_ids(c.get("config").pipelines_operator_ids);
	const result = await docs.pending_reviews(db, auth_user.id, operators);
	if (!result.ok) return c.json({ error: result.error.kind }, 500);
	return c.json({ items: filter_to_scope(project_scope_of(c), result.value, (item) => item.project_id) });
});

export default app;
