import { milestones } from "@devpad/core/services";
import { upsert_milestone } from "@devpad/schema";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { service_channel, type AppContext } from "../../bindings.js";
import { requireAuth } from "../../middleware/auth.js";
import {
	filter_to_scope,
	is_project_scope_denied,
	project_scope_of,
	projectScopeDeniedResponse,
} from "../../middleware/scope-guard.js";

const app = new Hono<AppContext>();

app.get("/", requireAuth, async (c) => {
	const db = c.get("db");
	const auth_user = c.get("user");
	if (!auth_user) return c.json({ error: "Unauthorized" }, 401);

	const result = await milestones.getUserMilestones(db, auth_user.id);
	if (!result.ok) return c.json({ error: result.error.kind }, 500);
	return c.json(filter_to_scope(project_scope_of(c), result.value, (m) => m.project_id));
});

app.get("/:id", requireAuth, async (c) => {
	const db = c.get("db");
	const milestone_id = c.req.param("id");

	if (!milestone_id) return c.json({ error: "Missing milestone ID" }, 400);

	const result = await milestones.getMilestone(db, milestone_id);
	if (!result.ok) {
		if (result.error.kind === "not_found") return c.json({ error: "Milestone not found" }, 404);
		return c.json({ error: result.error.kind }, 500);
	}
	if (!result.value) return c.json({ error: "Milestone not found" }, 404);
	if (is_project_scope_denied(project_scope_of(c), result.value.project_id))
		return c.json({ error: "Milestone not found" }, 404);
	return c.json(result.value);
});

app.post("/", requireAuth, zValidator("json", upsert_milestone), async (c) => {
	const db = c.get("db");
	const auth_user = c.get("user");
	if (!auth_user) return c.json({ error: "Unauthorized" }, 401);
	const data = c.req.valid("json");

	if (is_project_scope_denied(project_scope_of(c), data.project_id)) return projectScopeDeniedResponse(c);

	const auth_channel = service_channel(c.get("auth_channel"));
	const result = await milestones.upsertMilestone(db, data, auth_user.id, auth_channel);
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

app.patch("/:id", requireAuth, zValidator("json", upsert_milestone), async (c) => {
	const db = c.get("db");
	const auth_user = c.get("user");
	if (!auth_user) return c.json({ error: "Unauthorized" }, 401);
	const milestone_id = c.req.param("id");
	const data = c.req.valid("json");

	if (!milestone_id) return c.json({ error: "Missing milestone ID" }, 400);

	const scope = project_scope_of(c);
	if (scope) {
		const stored = await milestones.getMilestone(db, milestone_id);
		if (stored.ok && stored.value && is_project_scope_denied(scope, stored.value.project_id))
			return projectScopeDeniedResponse(c);
		if (is_project_scope_denied(scope, data.project_id)) return projectScopeDeniedResponse(c);
	}

	const update_data = { ...data, id: milestone_id };
	const auth_channel = service_channel(c.get("auth_channel"));
	const result = await milestones.upsertMilestone(db, update_data, auth_user.id, auth_channel);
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
	const milestone_id = c.req.param("id");

	if (!milestone_id) return c.json({ error: "Missing milestone ID" }, 400);

	const stored = await milestones.getMilestone(db, milestone_id);
	if (is_project_scope_denied(project_scope_of(c), stored.ok && stored.value ? stored.value.project_id : null))
		return projectScopeDeniedResponse(c);

	const auth_channel = service_channel(c.get("auth_channel"));
	const result = await milestones.deleteMilestone(db, milestone_id, auth_user.id, auth_channel);
	if (!result.ok) {
		if (result.error.kind === "forbidden") return c.json({ error: result.error.message }, 401);
		if (result.error.kind === "not_found") return c.json({ error: `${result.error.resource} not found` }, 404);
		return c.json({ error: result.error.kind }, 500);
	}
	return c.json({ success: true, message: "Milestone deleted" });
});

app.get("/:id/goals", requireAuth, async (c) => {
	const db = c.get("db");
	const milestone_id = c.req.param("id");

	if (!milestone_id) return c.json({ error: "Missing milestone ID" }, 400);

	const milestone_result = await milestones.getMilestone(db, milestone_id);
	if (!milestone_result.ok) {
		if (milestone_result.error.kind === "not_found") return c.json({ error: "Milestone not found" }, 404);
		return c.json({ error: milestone_result.error.kind }, 500);
	}
	if (!milestone_result.value) return c.json({ error: "Milestone not found" }, 404);
	if (is_project_scope_denied(project_scope_of(c), milestone_result.value.project_id))
		return c.json({ error: "Milestone not found" }, 404);

	const { goals } = await import("@devpad/core/services");
	const result = await goals.getMilestoneGoals(db, milestone_id);
	if (!result.ok) return c.json({ error: result.error.kind }, 500);
	return c.json(result.value);
});

export default app;
