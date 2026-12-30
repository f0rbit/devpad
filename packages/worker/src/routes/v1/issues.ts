import {
	consumer_project_id,
	file_upstream,
	target_project_id,
	type FileUpstreamError,
} from "@devpad/core/services/github/file-upstream";
import { http_github_app_provider } from "@devpad/core/services/github/app-provider";
import { file_upstream_request } from "@devpad/schema/inbox";
import { zValidator } from "@hono/zod-validator";
import type { Context } from "hono";
import { Hono } from "hono";
import type { AppContext } from "../../bindings.js";
import { service_channel } from "../../bindings.js";
import { requireAuth } from "../../middleware/auth.js";
import { is_project_scope_denied, project_scope_of, require_key_scope } from "../../middleware/scope-guard.js";

/**
 * devpad-inbox (task 2.5, AD-14) — `POST /issues/file-upstream`: file an
 * upstream issue through the caller's installed GitHub App, mirror it and
 * block the consumer. Owner-scoped (`requireAuth`) — both browser sessions
 * and API keys are allowed, because agents call this; per AD-24 (task 6.4)
 * a key must be scoped `devpad` or `all`, and a project-scoped key must
 * match the consumer project AND file into a repo mapped inside its own
 * scope (404 otherwise, fail closed — an unmapped target is a 404 too). The
 * check principal never reaches it: `checkPrincipalMiddleware` denies every
 * non-GET/HEAD request before the route runs.
 */

const app = new Hono<AppContext>();

type HonoContext = Context<AppContext>;

const bad_request = (c: HonoContext, error: { message?: string }): Response =>
	c.json({ error: "bad_request", message: error.message }, 400);

/**
 * Maps a `FileUpstreamError` (ServiceError | GitHubAppError | MirrorError |
 * GraphError) to its status + body. The wire envelope
 * (`file_upstream_error_wire`) is the `repo_not_installed` shape — a typed
 * 404 carrying the App install URL, exactly what the CLI's exit-3 path
 * parses. Provider failures (`network`/`decode`/`internal`/`unauthorized`,
 * and a `validation` that carries GitHub's own `status` rather than
 * devpad's field errors) are 502 — the upstream call failed, not the body.
 */
const file_upstream_error_response = (c: HonoContext, error: FileUpstreamError): Response => {
	switch (error.kind) {
		case "repo_not_installed":
			return c.json(
				{
					error: "repo_not_installed",
					repo: error.repo,
					install_url: error.install_url,
					...(error.message !== undefined ? { message: error.message } : {}),
				},
				404,
			);
		case "not_found":
			// A provider `not_found` (GitHubAppError) carries no `resource`.
			return "resource" in error
				? c.json({ error: "not_found", resource: error.resource }, 404)
				: c.json({ error: "not_found" }, 404);
		case "validation":
			// A provider `validation` carries GitHub's `status`; devpad's own
			// carries its `errors` field map — the caller's body is at fault only
			// in the second shape.
			return "status" in error
				? c.json({ error: "upstream_error", message: error.message }, 502)
				: c.json({ error: "validation", errors: error.errors }, 400);
		case "bad_request":
			return bad_request(c, error);
		case "graph_conflict":
			return c.json({ error: error.message, current: error.current }, 409);
		case "cycle_detected":
		case "depth_exceeded":
		case "children_cap_exceeded":
			return c.json({ error: error.message }, 422);
		case "github_owned":
			return c.json({ error: "github_owned", fields: error.fields, url: error.url }, 409);
		case "conflict":
		case "protected":
			return c.json({ error: error.kind }, 409);
		case "rate_limited":
			return c.json({ error: "rate_limited", retry_after: error.retry_after }, 429);
		case "not_configured":
			return c.json({ error: "github_app_not_configured" }, 501);
		case "network":
		case "decode":
		case "internal":
		case "unauthorized":
			return c.json({ error: "upstream_error", message: error.message }, 502);
		case "validation_error":
			return c.json({ error: "validation_error", field: error.field }, 400);
		case "approval_channel":
			return c.json({ error: "approval_channel", task_id: error.task_id }, 403);
		case "forbidden":
			return c.json({ error: "forbidden" }, 403);
		// AD-22 — a tenant mismatch must be indistinguishable from "not found".
		case "tenant_mismatch":
			return c.json(null, 404);
		// AD-24 — destructive/human-only operations off an API key; the claim
		// flow's `session_required` wire code, reused.
		case "session_required":
			return c.json({ error: "session_required" }, 403);
		// Task 6.2/6.3 — the mapped repo left the installation (removed or
		// transferred away); 6.4's route-level map owns the final shape.
		case "repo_removed":
			return c.json({ error: "repo_removed" }, 409);
		case "signoff_required":
			return c.json({ error: error.message, code: error.kind, task_id: error.task_id }, 409);
		case "api_error":
		case "auth_expired":
		case "network_error":
		case "parse_error":
		case "store_error":
		case "encryption_error":
		case "db_error":
		case "scan_error":
		case "github_error":
		case "reopen_rejected":
			return c.json({ error: error.kind }, 500);
	}
};

app.post(
	"/file-upstream",
	requireAuth,
	// AD-24 (task 6.4) — only `devpad`/`all` keys may file upstream issues;
	// narrow-scoped keys (blog/media/pulse) are 403 before anything else.
	// The check principal is already denied (non-GET) upstream.
	require_key_scope(["devpad", "all"]),
	zValidator("json", file_upstream_request),
	async (c) => {
		const user = c.get("user");
		if (!user) return c.json({ error: "Unauthorized" }, 401);

		const config = c.get("config");
		// Fail before anything else when the App itself is absent — a 501 beats a
		// misleading `repo_not_installed` that points at a non-existent install
		// page.
		if ("kind" in config.github_app) return c.json({ error: "github_app_not_configured" }, 501);
		const provider = c.get("github_app_provider") ?? http_github_app_provider({ credentials: config.github_app });

		// A project-scoped API key may only file on behalf of a project inside
		// its scope — the consumer variant resolves to that project (task /
		// project / repo alike), and a mismatch or unresolvable consumer is the
		// same 404 the service would return, so existence never leaks.
		const scope = project_scope_of(c);
		if (scope !== null) {
			const consumer_project = await consumer_project_id(c.get("db"), user.id, c.req.valid("json").consumer);
			if (is_project_scope_denied(scope, consumer_project)) return c.json(null, 404);
			// Fail closed on the target too: a project-scoped key files only
			// into repos mapped inside its own project — the mirror would land
			// there — so an UNMAPPED target is the same 404 (AD-24, task 6.4).
			const target_project = await target_project_id(
				c.get("db"),
				user.id,
				c.req.valid("json").target_repo,
				config.github_app.slug,
			);
			if (target_project === null || is_project_scope_denied(scope, target_project)) return c.json(null, 404);
		}

		const result = await file_upstream(
			c.get("db"),
			provider,
			// Task 6.2's caller contract — the channel becomes `task_issue.filed_via`.
			{ ...c.req.valid("json"), user_id: user.id, channel: service_channel(c.get("auth_channel")) },
			config.github_app.slug,
		);
		if (!result.ok) return file_upstream_error_response(c, result.error);
		// `duplicates` is a 200 body (`kind: "duplicates"`), never an error.
		return c.json(result.value, 200);
	},
);

export default app;
