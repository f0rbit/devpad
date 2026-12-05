import { projects, scanning } from "@devpad/core/services";
import { Hono } from "hono";
import { stream } from "hono/streaming";
import { z } from "zod";
import type { AppContext } from "../../bindings.js";
import { requireAuth } from "../../middleware/auth.js";
import { is_project_scope_denied, project_scope_of, projectScopeDeniedResponse } from "../../middleware/scope-guard.js";
import { noop_log } from "../../lib/log.js";

const app = new Hono<AppContext>();

const scan_status_schema = z.object({
	id: z.number(),
	actions: z.record(z.string(), z.array(z.string())),
	titles: z.record(z.string(), z.string()),
	approved: z.boolean(),
});

app.post("/scan", requireAuth, async (c) => {
	const db = c.get("db");
	const auth_user = c.get("user");
	if (!auth_user) return c.json({ error: "Unauthorized" }, 401);
	const session = c.get("session");

	if (!session?.access_token) return c.json({ error: "Authentication required" }, 401);
	const access_token = session.access_token;

	const project_id = c.req.query("project_id");
	if (!project_id) return c.json({ error: "project_id parameter required" }, 400);

	const scoped_project = await projects.getProject(db, auth_user.id, project_id);
	if (scoped_project.ok && is_project_scope_denied(project_scope_of(c), scoped_project.value.id))
		return projectScopeDeniedResponse(c);

	const log = c.get("log") ?? noop_log;
	const span = log.span("github_scan");
	return stream(c, async (s) => {
		try {
			for await (const chunk of scanning.initiateScan(db, project_id, auth_user.id, access_token)) {
				await s.write(chunk);
			}
			span.end({ status: "ok", project_id });
		} catch (error) {
			log.error("github scan stream failed", error, { project_id });
			span.end({ status: "error", project_id });
			await s.write("error: scan failed\n");
		}
	});
});

app.get("/updates", requireAuth, async (c) => {
	const db = c.get("db");
	const auth_user = c.get("user");
	if (!auth_user) return c.json({ error: "Unauthorized" }, 401);
	const project_id = c.req.query("project_id");

	if (!project_id) return c.json({ error: "project_id required" }, 400);

	const scoped_project = await projects.getProject(db, auth_user.id, project_id);
	if (scoped_project.ok && is_project_scope_denied(project_scope_of(c), scoped_project.value.id))
		return projectScopeDeniedResponse(c);

	const result = await scanning.getPendingUpdates(db, project_id, auth_user.id);
	if (!result.ok) return c.json({ error: result.error.kind }, 500);
	return c.json({ updates: result.value });
});

app.post("/scan_status", requireAuth, async (c) => {
	const db = c.get("db");
	const auth_user = c.get("user");
	if (!auth_user) return c.json({ error: "Unauthorized" }, 401);
	const project_id = c.req.query("project_id");

	if (!project_id) return c.json({ error: "project_id parameter required" }, 400);

	const scoped_project = await projects.getProject(db, auth_user.id, project_id);
	if (scoped_project.ok && is_project_scope_denied(project_scope_of(c), scoped_project.value.id))
		return projectScopeDeniedResponse(c);

	const body = await c.req.json();
	const parsed = scan_status_schema.safeParse(body);
	if (!parsed.success) return c.json({ error: "Invalid request body", details: parsed.error }, 400);

	const { id: update_id, actions, titles, approved } = parsed.data;

	const result = await scanning.processScanResults(db, project_id, auth_user.id, update_id, actions, titles, approved);
	if (!result.ok) return c.json({ error: result.error.kind }, 400);
	return c.json({ success: true });
});

export default app;
