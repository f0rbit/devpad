import { action } from "@devpad/core/services";
import { Hono } from "hono";
import type { AppContext } from "../../bindings.js";
import { requireAuth } from "../../middleware/auth.js";
import { filter_to_scope, project_scope_of, type ProjectScope } from "../../middleware/scope-guard.js";

const app = new Hono<AppContext>();

/**
 * phase 3 (task 3.4b) — an AI session narrowed to the caller's project
 * scope: out-of-scope actions are dropped and the derived fields
 * (start/end, count, entities_touched, summary) recomputed from what
 * remains, so an out-of-scope entity never leaks through any of them.
 * Sessions with nothing left disappear entirely. Mirrors `buildSession` in
 * `action.ts` (not exported — this is the route-level projection of it).
 */
function scoped_session(scope: ProjectScope, session: action.AISession): action.AISession | null {
	const actions = filter_to_scope(scope, session.actions, (a) => a.data.project_id);
	if (actions.length === 0) return null;

	const sorted = actions.toSorted((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());
	const entity_ids = new Set<string>();
	const type_counts: Record<string, number> = {};
	for (const a of sorted) {
		if (a.data.task_id) entity_ids.add(a.data.task_id);
		if (a.data.project_id) entity_ids.add(a.data.project_id);
		const base_type = a.type.replace(/^(CREATE|UPDATE|DELETE)_/, "").toLowerCase();
		const verb = a.type.startsWith("CREATE") ? "Created" : a.type.startsWith("UPDATE") ? "Updated" : "Deleted";
		const key = `${verb} ${base_type}`;
		type_counts[key] = (type_counts[key] ?? 0) + 1;
	}
	const summary = Object.entries(type_counts)
		.map(([key, count]) => `${key}${count > 1 ? "s" : ""}: ${String(count)}`)
		.join(", ");

	return {
		started_at: sorted[0].created_at,
		ended_at: sorted[sorted.length - 1].created_at,
		action_count: sorted.length,
		actions: sorted,
		entities_touched: Array.from(entity_ids),
		summary,
	};
}

const scoped_sessions = (scope: ProjectScope, sessions: action.AISession[]): action.AISession[] =>
	sessions.flatMap((session) => {
		const scoped = scoped_session(scope, session);
		return scoped ? [scoped] : [];
	});

app.get("/ai", requireAuth, async (c) => {
	const db = c.get("db");
	const auth_user = c.get("user");
	if (!auth_user) return c.json({ error: "Unauthorized" }, 401);
	const query = c.req.query();

	const options: { limit?: number; since?: string } = {};
	if (query.limit) options.limit = parseInt(query.limit, 10);
	if (query.since) options.since = query.since;

	const result = await action.getAIActivity(db, auth_user.id, options);
	if (!result.ok) return c.json({ error: result.error.kind }, 500);
	const scope = project_scope_of(c);
	return c.json({ sessions: scope ? scoped_sessions(scope, result.value) : result.value });
});

export default app;
