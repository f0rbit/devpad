import { action, docs, graph, hooks, tags, tasks } from "@devpad/core/services";
import { batchedQuery } from "@devpad/core/services/batch";
import {
	advance_stage_request,
	type ApplyOp,
	apply_request,
	claim_request,
	done_request,
	save_tags_request,
	type UpsertTag,
	upsert_task_link,
	upsert_todo,
} from "@devpad/schema";
import { GRAPH_DEPTH_CAP } from "@devpad/schema/database/schema";
import { tag, task, task_link } from "@devpad/schema/database";
import { zValidator } from "@hono/zod-validator";
import { eq, inArray } from "drizzle-orm";
import type { Context } from "hono";
import { Hono } from "hono";
import { service_channel, type AppContext } from "../../bindings.js";
import { app_slug_of } from "../../lib/app-slug.js";
import { requireAuth } from "../../middleware/auth.js";
import { filter_to_scope, is_project_scope_denied, project_scope_of } from "../../middleware/scope-guard.js";

const app = new Hono<AppContext>();

const READY_DEFAULT_LIMIT = 20;
const READY_MAX_LIMIT = 100;

/**
 * phase 3 (task 3.4b) — a read/write denied by the project scope. The check
 * principal gets a bare 404 (never learns the resource exists); scoped API
 * keys keep the 403 status their existing guards are pinned to
 * (tests/integration/scoped-keys.test.ts).
 */
function scope_denied_response(c: Context<AppContext>) {
	if (c.get("auth_channel") === "check") return c.json(null, 404);
	return c.json({ error: "Forbidden: API key is scoped to a different project" }, 403);
}

/** Maps a GraphError to the right HTTP status + body shape — shared across every graph-mutating route. */
function graph_error_response(
	c: Context<AppContext>,
	error: { kind: string; message?: string; fields?: string[]; url?: string; [k: string]: unknown },
) {
	if (error.kind === "graph_conflict") return c.json({ error: error.message, current: error.current }, 409);
	if (error.kind === "cycle_detected" || error.kind === "depth_exceeded" || error.kind === "children_cap_exceeded") {
		return c.json({ error: error.message }, 422);
	}
	if (error.kind === "not_found") return c.json(null, 404);
	if (error.kind === "bad_request") return c.json({ error: error.message }, 400);
	if (error.kind === "forbidden") return c.json({ error: error.message }, 401);
	// v2.4 (task A4.3) — approval-kind tasks are human-only completable.
	if (error.kind === "approval_channel") return c.json({ error: error.message, task_id: error.task_id }, 403);
	// devpad-inbox (task 1.4, AD-6) — a write/complete on an ACTIVE GitHub
	// mirror is rejected 409 with the guidance to fix it on GitHub; `force`
	// never overrides this, so /done (through the engine) lands here too.
	if (error.kind === "github_owned")
		return c.json({ error: "github_owned", fields: error.fields, url: error.url, message: error.message }, 409);
	if (error.kind === "signoff_required") {
		return c.json({ error: error.message, code: error.kind, task_id: error.task_id }, 409);
	}
	if (error.kind === "conflict") return c.json({ error: error.message }, 409);
	if (error.kind === "protected")
		return c.json(
			{
				error: error.message,
				entity_id: error.entity_id,
				modified_by: error.modified_by,
				modified_at: error.modified_at,
			},
			409,
		);
	return c.json({ error: error.kind }, 500);
}

const is_handle = (v: string) => v.startsWith("$");

/** Concrete (non-`$N`-handle) task ids referenced anywhere in an apply batch — used to pre-flight ownership. */
function referenced_task_ids(ops: ApplyOp[]): string[] {
	const ids: string[] = [];
	for (const op of ops) {
		if (op.op === "create") continue;
		if (op.op === "link") {
			if (!is_handle(op.link.src_id)) ids.push(op.link.src_id);
			if (op.link.dst_id && !is_handle(op.link.dst_id)) ids.push(op.link.dst_id);
			continue;
		}
		if (!is_handle(op.id)) ids.push(op.id);
		if (op.op === "reparent" && op.parent_id && !is_handle(op.parent_id)) ids.push(op.parent_id);
	}
	return ids;
}

app.get("/", requireAuth, async (c) => {
	const db = c.get("db");
	const auth_user = c.get("user");
	if (!auth_user) return c.json({ error: "Unauthorized" }, 401);
	const scope = project_scope_of(c);
	const query = c.req.query();

	if (query.id) {
		const result = await tasks.getTask(db, query.id, app_slug_of(c.get("config")));
		if (!result.ok) return c.json({ error: result.error.kind }, 500);
		if (!result.value) return c.json(null, 404);
		if (result.value.task.owner_id !== auth_user.id) return c.json(null, 401);
		if (is_project_scope_denied(scope, result.value.task.project_id)) return scope_denied_response(c);
		return c.json(result.value);
	}

	if (query.tag) {
		const result = await tasks.getTasksByTag(db, query.tag, app_slug_of(c.get("config")));
		if (!result.ok) return c.json({ error: result.error.kind }, 500);
		return c.json(filter_to_scope(scope, result.value, (t) => t.task.project_id));
	}

	if (query.project) {
		const result = await tasks.getProjectTasks(db, query.project, app_slug_of(c.get("config")));
		if (!result.ok) return c.json({ error: result.error.kind }, 500);
		return c.json(filter_to_scope(scope, result.value, (t) => t.task.project_id));
	}

	const result = await tasks.getUserTasks(db, auth_user.id, app_slug_of(c.get("config")));
	if (!result.ok) return c.json({ error: result.error.kind }, 500);
	return c.json(filter_to_scope(scope, result.value, (t) => t.task.project_id));
});

app.get("/history/:task_id", requireAuth, async (c) => {
	const db = c.get("db");
	const auth_user = c.get("user");
	if (!auth_user) return c.json({ error: "Unauthorized" }, 401);
	const task_id = c.req.param("task_id");

	if (!task_id) return c.json({ error: "Missing task_id parameter" }, 400);

	const task_result = await tasks.getTask(db, task_id, null, { include_deleted: true });
	if (!task_result.ok) return c.json({ error: task_result.error.kind }, 500);
	if (!task_result.value) return c.json(null, 404);
	if (task_result.value.task.owner_id !== auth_user.id) return c.json({ error: "Unauthorized" }, 401);
	if (is_project_scope_denied(project_scope_of(c), task_result.value.task.project_id)) return scope_denied_response(c);

	const result = await action.getTaskHistory(db, task_id);
	if (!result.ok) return c.json({ error: result.error.kind }, 500);
	return c.json(result.value);
});

app.patch("/", requireAuth, zValidator("json", upsert_todo), async (c) => {
	const db = c.get("db");
	const auth_user = c.get("user");
	if (!auth_user) return c.json({ error: "Unauthorized" }, 401);
	const data = c.req.valid("json");
	const body = await c.req.json();

	if (data.owner_id !== auth_user.id) {
		return c.json({ error: "Unauthorized: owner_id mismatch" }, 401);
	}
	if (is_project_scope_denied(project_scope_of(c), data.project_id ?? null)) return scope_denied_response(c);

	let tag_list: UpsertTag[] = [];
	if (body.tags) {
		const tag_parse = save_tags_request.safeParse(body.tags);
		if (!tag_parse.success) return c.json({ error: tag_parse.error.message }, 400);
		tag_list = tag_parse.data;
	}

	const auth_channel = service_channel(c.get("auth_channel"));
	const result = await tasks.upsertTask(db, data, tag_list, auth_user.id, auth_channel, app_slug_of(c.get("config")));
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
		if (result.error.kind === "bad_request") return c.json({ error: result.error.message }, 400);
		if (result.error.kind === "not_found") return c.json(null, 404);
		// v2.4 (task A4.3) — a fresh-complete on an approval-kind task routes
		// through the same engine as `/done`; approval_channel is 403 here too.
		if (result.error.kind === "approval_channel") {
			return c.json({ error: result.error.message, task_id: result.error.task_id }, 403);
		}
		if (result.error.kind === "signoff_required") {
			return c.json({ error: result.error.message, code: result.error.kind, task_id: result.error.task_id }, 409);
		}
		// devpad-inbox (task 1.4, AD-6) — mirrored task's title/description are
		// github-owned; `force` does not override.
		if (result.error.kind === "github_owned") {
			return c.json(
				{
					error: "github_owned",
					fields: result.error.fields,
					url: result.error.url,
					message: result.error.message,
				},
				409,
			);
		}
		return c.json({ error: result.error.kind }, 500);
	}
	return c.json(result.value);
});

app.patch("/save_tags", requireAuth, zValidator("json", save_tags_request), async (c) => {
	const db = c.get("db");
	const auth_user = c.get("user");
	if (!auth_user) return c.json({ error: "Unauthorized" }, 401);
	const data = c.req.valid("json");

	for (const t of data) {
		if (t.owner_id && t.owner_id !== auth_user.id) {
			return c.json({ error: "Unauthorized: owner_id mismatch" }, 401);
		}
	}

	const results = await Promise.all(data.map((t) => tags.upsertTag(db, t)));
	const failed = results.find((r) => !r.ok);
	if (failed) return c.json({ error: "Error saving tags" }, 500);

	const tag_ids = results.filter((r) => r.ok).map((r) => r.value);
	if (tag_ids.length !== data.length) return c.json({ error: "Tag upsert returned incorrect rows" }, 500);

	const full_tags = await db.select().from(tag).where(inArray(tag.id, tag_ids));
	return c.json(full_tags);
});

app.get("/ready", requireAuth, async (c) => {
	const db = c.get("db");
	const auth_user = c.get("user");
	if (!auth_user) return c.json({ error: "Unauthorized" }, 401);
	const query = c.req.query();

	const parsed_limit = Number(query.limit);
	const limit =
		Number.isFinite(parsed_limit) && parsed_limit > 0 ? Math.min(parsed_limit, READY_MAX_LIMIT) : READY_DEFAULT_LIMIT;

	const result = await graph.ready(db, {
		owner_id: auth_user.id,
		project_id: query.project,
		limit,
		cursor: query.cursor,
	});
	if (!result.ok) return c.json({ error: result.error.kind }, 500);

	// devpad inbox (AD-19, task 1.7) — ownership rides every read.
	const in_scope = filter_to_scope(project_scope_of(c), result.value.items, (t) => t.project_id);
	const with_meta = await graph.attach_ownership(db, in_scope, app_slug_of(c.get("config")));
	if (!with_meta.ok) return c.json({ error: with_meta.error.kind }, 500);
	return c.json({ items: with_meta.value, next_cursor: result.value.next_cursor });
});

app.get("/:id/tree", requireAuth, async (c) => {
	const db = c.get("db");
	const auth_user = c.get("user");
	if (!auth_user) return c.json({ error: "Unauthorized" }, 401);
	const id = c.req.param("id");

	// A graph-primitive route (like ancestors/near below) — deliberately
	// `graph.get_task_row`, NOT `tasks.getTask`: the latter excludes
	// kind IN ('milestone','goal') (task A5's fold), which would 404 the
	// milestone lens's own `tree()` calls. Graph primitives fold milestone/
	// goal in on purpose (see the task-graph skill's fold notes).
	const root = await graph.get_task_row(db, id);
	if (!root || root.deleted) return c.json(null, 404);
	if (root.owner_id !== auth_user.id) return c.json(null, 401);
	if (is_project_scope_denied(project_scope_of(c), root.project_id)) return scope_denied_response(c);

	const parsed_depth = Number(c.req.query("depth"));
	const depth =
		Number.isFinite(parsed_depth) && parsed_depth > 0 ? Math.min(parsed_depth, GRAPH_DEPTH_CAP) : GRAPH_DEPTH_CAP;

	const result = await graph.subtree(db, id, depth);
	if (!result.ok) return c.json({ error: result.error.kind }, 500);

	const all_ids = [id, ...result.value.map((t) => t.id)];
	const rollups_result = await graph.rollups_for(db, all_ids);
	if (!rollups_result.ok) return c.json({ error: rollups_result.error.kind }, 500);

	const edge_summary_result = await graph.edge_summary_for(db, all_ids, auth_user.id);
	if (!edge_summary_result.ok) return c.json({ error: edge_summary_result.error.kind }, 500);

	// devpad inbox (AD-19, task 1.7) — ownership rides every read (root +
	// descendants in ONE batched read; [0] is the root, the rest the subtree).
	const with_meta = await graph.attach_ownership(db, [root, ...result.value], app_slug_of(c.get("config")));
	if (!with_meta.ok) return c.json({ error: with_meta.error.kind }, 500);
	const [root_meta] = with_meta.value;

	return c.json({
		task: root_meta,
		descendants: with_meta.value.slice(1),
		rollups: rollups_result.value,
		edge_summary: edge_summary_result.value,
	});
});

/** Immediate-parent-first ancestor chain — powers the outline's zoom breadcrumbs (v2.4, task B1.3). */
app.get("/:id/ancestors", requireAuth, async (c) => {
	const db = c.get("db");
	const auth_user = c.get("user");
	if (!auth_user) return c.json({ error: "Unauthorized" }, 401);
	const id = c.req.param("id");

	const root = await graph.get_task_row(db, id); // graph primitive — see /tree's comment on fold kinds
	if (!root || root.deleted) return c.json(null, 404);
	if (root.owner_id !== auth_user.id) return c.json(null, 401);
	if (is_project_scope_denied(project_scope_of(c), root.project_id)) return scope_denied_response(c);

	const result = await graph.ancestors(db, id);
	if (!result.ok) return c.json({ error: result.error.kind }, 500);
	return c.json(result.value);
});

app.get("/:id/near", requireAuth, async (c) => {
	const db = c.get("db");
	const auth_user = c.get("user");
	if (!auth_user) return c.json({ error: "Unauthorized" }, 401);
	const id = c.req.param("id");

	const root = await graph.get_task_row(db, id); // graph primitive — see /tree's comment on fold kinds
	if (!root || root.deleted) return c.json(null, 404);
	if (root.owner_id !== auth_user.id) return c.json(null, 401);
	if (is_project_scope_denied(project_scope_of(c), root.project_id)) return scope_denied_response(c);

	const parsed_depth = Number(c.req.query("depth"));
	const depth = Number.isFinite(parsed_depth) && parsed_depth > 0 ? parsed_depth : undefined;

	const result = await graph.near(db, id, depth);
	if (!result.ok) return c.json({ error: result.error.kind }, 500);

	const scope = project_scope_of(c);
	const tasks_in_scope = filter_to_scope(scope, result.value.tasks, (t) => t.project_id);
	const kept_ids = new Set(tasks_in_scope.map((t) => t.id));
	// External-ref links (`tracks_metric`, `references`) have no dst task — they stay when their src is in scope.
	const links_in_scope = result.value.links.filter(
		(l) => kept_ids.has(l.src_id) && (l.dst_id === null || kept_ids.has(l.dst_id)),
	);

	const rollups_result = await graph.rollups_for(
		db,
		tasks_in_scope.map((t) => t.id),
	);
	if (!rollups_result.ok) return c.json({ error: rollups_result.error.kind }, 500);

	// devpad inbox (AD-19, task 1.7) — ownership rides every read.
	const with_meta = await graph.attach_ownership(db, tasks_in_scope, app_slug_of(c.get("config")));
	if (!with_meta.ok) return c.json({ error: with_meta.error.kind }, 500);

	return c.json({ ...result.value, tasks: with_meta.value, links: links_in_scope, rollups: rollups_result.value });
});

app.post("/:id/claim", requireAuth, zValidator("json", claim_request), async (c) => {
	const db = c.get("db");
	const auth_user = c.get("user");
	if (!auth_user) return c.json({ error: "Unauthorized" }, 401);
	const id = c.req.param("id");
	const data = c.req.valid("json");

	const existing = await tasks.getTask(db, id);
	if (!existing.ok) return c.json({ error: existing.error.kind }, 500);
	if (!existing.value) return c.json(null, 404);
	if (existing.value.task.owner_id !== auth_user.id) return c.json(null, 401);
	if (is_project_scope_denied(project_scope_of(c), existing.value.task.project_id)) return scope_denied_response(c);

	const result = await graph.claim(db, { id, actor: data.actor, base_rev: data.base_rev });
	if (!result.ok) return graph_error_response(c, result.error);
	return c.json(result.value);
});

/**
 * The single completion entrypoint (task A2.6) — every other completion
 * path (upsertTask's progress:"COMPLETED", the MCP tool, the CLI) either
 * calls SqlCompletionEngine directly or routes through this same endpoint.
 * `hooks_fired` is a placeholder until phase A3 wires real hook dispatch.
 */
app.post("/:id/done", requireAuth, zValidator("json", done_request), async (c) => {
	const db = c.get("db");
	const auth_user = c.get("user");
	if (!auth_user) return c.json({ error: "Unauthorized" }, 401);
	const id = c.req.param("id");
	const data = c.req.valid("json");

	const existing = await tasks.getTask(db, id);
	if (!existing.ok) return c.json({ error: existing.error.kind }, 500);
	if (!existing.value) return c.json(null, 404);
	if (existing.value.task.owner_id !== auth_user.id) return c.json(null, 401);
	if (is_project_scope_denied(project_scope_of(c), existing.value.task.project_id)) return scope_denied_response(c);

	const auth_channel = service_channel(c.get("auth_channel"));
	const engine = new graph.SqlCompletionEngine(db);
	const result = await engine.complete(id, auth_channel, data.base_rev);
	if (!result.ok) return graph_error_response(c, result.error);

	// v2.4 (task A3.4) — force an immediate dispatch attempt for exactly the
	// events this completion emitted, then report whichever finished
	// synchronously. See `hooks.hooks_fired_for`'s doc for why this is
	// best-effort, not a delivery guarantee.
	const event_ids = result.value.events.map((event) => event.event_id);
	const dispatch = c.get("dispatch");
	if (dispatch) await Promise.all(event_ids.map((event_id) => dispatch.send({ event_id })));
	const fired = await hooks.hooks_fired_for(db, event_ids);
	const hooks_fired = fired.ok ? fired.value : [];

	return c.json({ completed: result.value.completed, bubbled: result.value.bubbled, hooks_fired });
});

/**
 * v2.4 B2 — the outline's policy-only reopen affordance. The engine itself
 * (`SqlCompletionEngine.reopen`) is the sole enforcement point for "only a
 * `completed_via='policy'` task can be reopened this way" — this route adds
 * no extra check, it just maps `reopen_rejected` to a 409.
 */
app.post("/:id/reopen", requireAuth, async (c) => {
	const db = c.get("db");
	const auth_user = c.get("user");
	if (!auth_user) return c.json({ error: "Unauthorized" }, 401);
	const id = c.req.param("id");

	const existing = await tasks.getTask(db, id);
	if (!existing.ok) return c.json({ error: existing.error.kind }, 500);
	if (!existing.value) return c.json(null, 404);
	if (existing.value.task.owner_id !== auth_user.id) return c.json(null, 401);
	if (is_project_scope_denied(project_scope_of(c), existing.value.task.project_id)) return scope_denied_response(c);

	const auth_channel = service_channel(c.get("auth_channel"));
	const engine = new graph.SqlCompletionEngine(db);
	const result = await engine.reopen(id, auth_channel);
	if (!result.ok) {
		if (result.error.kind === "reopen_rejected") return c.json({ error: result.error.message }, 409);
		return graph_error_response(c, result.error);
	}

	return c.json({ reopened: result.value.reopened });
});

/**
 * v2.4 (task A4.5) — SDLC stage transitions. Gently enforced: a gated hop
 * missing its checkpoint is a 409 naming what's missing; `override: true`
 * always succeeds but audits (see `docs.advance`).
 */
app.post("/:id/stage", requireAuth, zValidator("json", advance_stage_request), async (c) => {
	const db = c.get("db");
	const auth_user = c.get("user");
	if (!auth_user) return c.json({ error: "Unauthorized" }, 401);
	const id = c.req.param("id");
	const data = c.req.valid("json");

	const existing = await tasks.getTask(db, id);
	if (!existing.ok) return c.json({ error: existing.error.kind }, 500);
	if (!existing.value) return c.json(null, 404);
	if (existing.value.task.owner_id !== auth_user.id) return c.json(null, 401);
	if (is_project_scope_denied(project_scope_of(c), existing.value.task.project_id)) return scope_denied_response(c);

	const auth_channel = service_channel(c.get("auth_channel"));
	const result = await docs.advance(db, id, data.to, {
		actor: auth_channel,
		override: data.override,
		reason: data.reason,
	});
	if (!result.ok) {
		if (result.error.kind === "not_found") return c.json(null, 404);
		if (result.error.kind === "conflict") return c.json({ error: result.error.message }, 409);
		return c.json({ error: result.error.kind }, 500);
	}
	return c.json(result.value);
});

app.post("/link", requireAuth, zValidator("json", upsert_task_link), async (c) => {
	const db = c.get("db");
	const auth_user = c.get("user");
	if (!auth_user) return c.json({ error: "Unauthorized" }, 401);
	const data = c.req.valid("json");

	const src = await tasks.getTask(db, data.src_id);
	if (!src.ok) return c.json({ error: src.error.kind }, 500);
	if (!src.value || src.value.task.owner_id !== auth_user.id) return c.json(null, 401);
	if (is_project_scope_denied(project_scope_of(c), src.value.task.project_id)) return scope_denied_response(c);

	const result = await graph.add_link(db, data);
	if (!result.ok) return graph_error_response(c, result.error);
	return c.json(result.value);
});

app.delete("/link/:id", requireAuth, async (c) => {
	const db = c.get("db");
	const auth_user = c.get("user");
	if (!auth_user) return c.json({ error: "Unauthorized" }, 401);
	const id = c.req.param("id");

	const link_rows = await db.select().from(task_link).where(eq(task_link.id, id));
	if (link_rows.length === 0) return c.json(null, 404);
	const link = link_rows[0];

	const src = await tasks.getTask(db, link.src_id);
	if (!src.ok || !src.value || src.value.task.owner_id !== auth_user.id) return c.json(null, 401);
	if (is_project_scope_denied(project_scope_of(c), src.value.task.project_id)) return scope_denied_response(c);

	const result = await graph.remove_link(db, id);
	if (!result.ok) return graph_error_response(c, result.error);
	return c.json({ success: true });
});

app.delete("/:id", requireAuth, async (c) => {
	const db = c.get("db");
	const auth_user = c.get("user");
	if (!auth_user) return c.json({ error: "Unauthorized" }, 401);
	const id = c.req.param("id");

	const existing = await graph.get_task_row(db, id); // fold kinds must reach the service's refusal
	if (!existing || existing.deleted || existing.owner_id !== auth_user.id) return c.json(null, 404);
	if (is_project_scope_denied(project_scope_of(c), existing.project_id)) return scope_denied_response(c);

	const auth_channel = service_channel(c.get("auth_channel"));
	const result = await tasks.delete_task(db, id, auth_user.id, auth_channel, c.req.query("force") === "true");
	if (!result.ok) return graph_error_response(c, result.error);
	return c.json({ success: true });
});

app.post("/apply", requireAuth, zValidator("json", apply_request), async (c) => {
	const db = c.get("db");
	const auth_user = c.get("user");
	if (!auth_user) return c.json({ error: "Unauthorized" }, 401);
	const data = c.req.valid("json");

	const ids = referenced_task_ids(data.ops);
	const scope = project_scope_of(c);
	if (ids.length > 0) {
		// Chunked: an apply batch is untrusted-request-sized and can reference
		// hundreds of task ids (scanner-driven apply).
		const rows = await batchedQuery(
			ids,
			(condition) =>
				db.select({ id: task.id, owner_id: task.owner_id, project_id: task.project_id }).from(task).where(condition),
			task.id,
		);
		const foreign = rows.find((r) => r.owner_id !== auth_user.id);
		if (foreign) return c.json({ error: "Unauthorized: task belongs to another owner" }, 401);
		const out_of_scope = rows.find((r) => is_project_scope_denied(scope, r.project_id));
		if (out_of_scope) return scope_denied_response(c);
	}
	const creates_out_of_scope = data.ops.some(
		(op) => op.op === "create" && is_project_scope_denied(scope, op.data.project_id ?? null),
	);
	if (creates_out_of_scope) return scope_denied_response(c);

	const result = await graph.apply(db, data, { owner_id: auth_user.id });
	if (!result.ok) {
		if (result.error.kind === "apply_op_failed") {
			if (result.error.error.kind === "bad_request") {
				return c.json({ error: result.error.error.message, op_index: result.error.op_index }, 400);
			}
			// v2.4 (task A4.3) — an approval-kind task's guard failing inside a
			// batch is a 403 (human-only), not a generic 409 op conflict.
			if (result.error.error.kind === "approval_channel") {
				return c.json({ error: result.error.error.message, task_id: result.error.error.task_id }, 403);
			}
			// devpad-inbox (task 1.4, AD-6) — a github-owned field write failing
			// inside a batch surfaces the full 409 shape, not a generic op
			// conflict.
			if (result.error.error.kind === "github_owned") {
				return c.json(
					{
						error: "github_owned",
						fields: result.error.error.fields,
						url: result.error.error.url,
						message: result.error.error.message,
						op_index: result.error.op_index,
					},
					409,
				);
			}
			if (result.error.error.kind === "signoff_required") {
				const { message, kind, task_id } = result.error.error;
				return c.json({ error: message, code: kind, task_id, op_index: result.error.op_index }, 409);
			}
			return c.json(
				{ error: result.error.error.kind, op_index: result.error.op_index, details: result.error.error },
				409,
			);
		}
		return graph_error_response(c, result.error);
	}
	return c.json(result.value);
});

export default app;
