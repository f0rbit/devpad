import { goals, milestones } from "@devpad/core/services";
import { upsert_goal } from "@devpad/schema";
import type { Database } from "@devpad/schema/database/types";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { service_channel, type AppContext } from "../../bindings.js";
import { requireAuth } from "../../middleware/auth.js";
import { is_project_scope_denied, project_scope_of, projectScopeDeniedResponse } from "../../middleware/scope-guard.js";

const app = new Hono<AppContext>();

/** A goal's effective project is its milestone's project — resolve once per write guard. */
async function goal_project_id(db: Database, goal_milestone_id: string) {
	const milestone_result = await milestones.getMilestone(db, goal_milestone_id);
	return milestone_result.ok && milestone_result.value ? milestone_result.value.project_id : null;
}

app.get("/", requireAuth, async (c) => {
	const db = c.get("db");
	const auth_user = c.get("user");
	if (!auth_user) return c.json({ error: "Unauthorized" }, 401);

	const result = await goals.getUserGoals(db, auth_user.id);
	if (!result.ok) return c.json({ error: result.error.kind }, 500);

	const scope = project_scope_of(c);
	if (!scope) return c.json(result.value);

	const scoped_milestones = await milestones.getUserMilestones(db, auth_user.id);
	const milestone_ids_in_scope = new Set(
		scoped_milestones.ok ? scoped_milestones.value.filter((m) => scope.has(m.project_id)).map((m) => m.id) : [],
	);
	return c.json(result.value.filter((g) => milestone_ids_in_scope.has(g.milestone_id)));
});

app.get("/:id", requireAuth, async (c) => {
	const db = c.get("db");
	const goal_id = c.req.param("id");

	if (!goal_id) return c.json({ error: "Missing goal ID" }, 400);

	const result = await goals.getGoal(db, goal_id);
	if (!result.ok) {
		if (result.error.kind === "not_found") return c.json({ error: "Goal not found" }, 404);
		return c.json({ error: result.error.kind }, 500);
	}
	if (!result.value) return c.json({ error: "Goal not found" }, 404);

	const scope = project_scope_of(c);
	if (scope) {
		const milestone_result = await milestones.getMilestone(db, result.value.milestone_id);
		const milestone_project_id =
			milestone_result.ok && milestone_result.value ? milestone_result.value.project_id : null;
		if (is_project_scope_denied(scope, milestone_project_id)) return c.json({ error: "Goal not found" }, 404);
	}
	return c.json(result.value);
});

app.post("/", requireAuth, zValidator("json", upsert_goal), async (c) => {
	const db = c.get("db");
	const auth_user = c.get("user");
	if (!auth_user) return c.json({ error: "Unauthorized" }, 401);
	const data = c.req.valid("json");

	if (is_project_scope_denied(project_scope_of(c), await goal_project_id(db, data.milestone_id)))
		return projectScopeDeniedResponse(c);

	const auth_channel = service_channel(c.get("auth_channel"));
	const result = await goals.upsertGoal(db, data, auth_user.id, auth_channel);
	if (!result.ok) {
		if (result.error.kind === "forbidden") return c.json({ error: result.error.message }, 401);
		if (result.error.kind === "protected")
			return c.json(
				{
					error: result.error.message,
					entity_id: result.error.entity_id,
					modified_by: result.error.modified_by,
					modified_at: result.error.modified_at,
				},
				409,
			);
		if (result.error.kind === "not_found") return c.json({ error: `${result.error.resource} not found` }, 404);
		return c.json({ error: result.error.kind }, 500);
	}
	return c.json(result.value);
});

app.patch("/:id", requireAuth, zValidator("json", upsert_goal), async (c) => {
	const db = c.get("db");
	const auth_user = c.get("user");
	if (!auth_user) return c.json({ error: "Unauthorized" }, 401);
	const goal_id = c.req.param("id");
	const data = c.req.valid("json");

	if (!goal_id) return c.json({ error: "Missing goal ID" }, 400);

	const scope = project_scope_of(c);
	if (scope) {
		const stored = await goals.getGoal(db, goal_id);
		if (
			is_project_scope_denied(
				scope,
				stored.ok && stored.value ? await goal_project_id(db, stored.value.milestone_id) : null,
			)
		)
			return projectScopeDeniedResponse(c);
		if (is_project_scope_denied(scope, await goal_project_id(db, data.milestone_id)))
			return projectScopeDeniedResponse(c);
	}

	const update_data = { ...data, id: goal_id };
	const auth_channel = service_channel(c.get("auth_channel"));
	const result = await goals.upsertGoal(db, update_data, auth_user.id, auth_channel);
	if (!result.ok) {
		if (result.error.kind === "forbidden") return c.json({ error: result.error.message }, 401);
		if (result.error.kind === "protected")
			return c.json(
				{
					error: result.error.message,
					entity_id: result.error.entity_id,
					modified_by: result.error.modified_by,
					modified_at: result.error.modified_at,
				},
				409,
			);
		if (result.error.kind === "not_found") return c.json({ error: `${result.error.resource} not found` }, 404);
		return c.json({ error: result.error.kind }, 500);
	}
	return c.json(result.value);
});

app.delete("/:id", requireAuth, async (c) => {
	const db = c.get("db");
	const auth_user = c.get("user");
	if (!auth_user) return c.json({ error: "Unauthorized" }, 401);
	const goal_id = c.req.param("id");

	if (!goal_id) return c.json({ error: "Missing goal ID" }, 400);

	const stored = await goals.getGoal(db, goal_id);
	if (
		is_project_scope_denied(
			project_scope_of(c),
			stored.ok && stored.value ? await goal_project_id(db, stored.value.milestone_id) : null,
		)
	)
		return projectScopeDeniedResponse(c);

	const auth_channel = service_channel(c.get("auth_channel"));
	const result = await goals.deleteGoal(db, goal_id, auth_user.id, auth_channel);
	if (!result.ok) {
		if (result.error.kind === "forbidden") return c.json({ error: result.error.message }, 401);
		if (result.error.kind === "not_found") return c.json({ error: `${result.error.resource} not found` }, 404);
		return c.json({ error: result.error.kind }, 500);
	}
	return c.json({ success: true, message: "Goal deleted" });
});

export default app;
