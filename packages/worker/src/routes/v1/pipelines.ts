/**
 * @module worker/routes/v1/pipelines
 *
 * Server-to-server proxy for the pipelines orchestrator, modelled on
 * `pulse.ts`. GitHub issue #156: the ApiClient's `client.pipelines.*`
 * paths (`/runs`, `/grants`, `/packages`, ...) resolve relative to the
 * devpad base URL, but the main worker only mounted
 * `/pipelines/dashboard` — every other call 404'd (and the orchestrator
 * would otherwise trust a client-supplied `user_id`).
 *
 * Per-request flow:
 *
 *  1. devpad auth (`requireAuth`) → `user` + `auth_channel`
 *     ("user" = session cookie, "api" = API key).
 *  2. Ownership: resolve the package (via `pipeline_run.package_id`,
 *     `pipeline_grant.package_id`, or the body/query package_id) and
 *     require `pipeline_package.owner_id === user.id`, or — when the
 *     package is linked to a project — `doesUserOwnProject`. Not owned
 *     or not found ⇒ 404 (never 403 — don't leak existence).
 *  3. Project scope (task 3.4b, via the shared `scope-guard`): project-scoped
 *     API keys and the `check` principal see only packages linked to their
 *     in-scope projects; a route with no project to match against is
 *     invisible to them (404, never 403). Unscoped list routes are filtered
 *     to visible packages — packages with no `project_id` are outside any
 *     non-null scope.
 *  4. Human-only at the proxy: approve, grant decisions, and re-dispatch
 *     reject api-channel callers with 403
 *     `{ error: "human_approval_required" }` — defence in depth alongside
 *     the orchestrator's own check. Cancel/rollback are allowed for both
 *     channels; for EXTERNAL-package rollbacks the orchestrator additionally
 *     enforces human-only itself, and that upstream 403 passes through this
 *     proxy unchanged (same `{ error: code }` shape, preserved status).
 *     Project-scoped API keys additionally cannot roll back, delete a
 *     package or change its deploy target (`guard_scoped_key`).
 *  5. Forward `${pipelines_api_base}${path}` with the orchestrator bearer
 *     token, `X-Devpad-Actor: <user.id>` and
 *     `X-Devpad-Actor-Channel: <user|api|check>` (`check` only on allowlisted
 *     reads; the orchestrator treats anything but `user` as non-human). Client-supplied
 *     `X-Devpad-Actor*` headers never pass (fresh header map) and
 *     `user_id` keys are stripped from every forwarded body; `owner_id`
 *     is overridden with the authenticated caller everywhere. Unscoped
 *     list routes are filtered to visible packages before responding.
 *     Upstream `{ ok: true, value }` envelopes are unwrapped for
 *     ApiClient callers, `{ ok: false, error }` → devpad's
 *     `{ error: code, message }` shape.
 *  6. Orchestrator unreachable / not configured ⇒ 503
 *     `{ error: "pipelines_unreachable" }`. No caching.
 *  7. Contract enforcement (verification-hardening 2.2): every route
 *     with a wire DTO parses the upstream value with the matching
 *     schema from `@devpad/schema/pipelines`; a mismatch ⇒ 502
 *     `{ error: "pipelines_contract_violation" }` (route + Zod issue
 *     paths logged) — a broken upstream body never reaches a page.
 */

import { pipelines, projects } from "@devpad/core/services";
import {
	pipeline_analysis_template_list_wire,
	pipeline_analysis_template_wire,
	pipeline_dispatch_ledger_wire,
	pipeline_grant_list_wire,
	pipeline_grant_wire,
	pipeline_ingest_response_wire,
	pipeline_oidc_trust_list_wire,
	pipeline_oidc_trust_wire,
	pipeline_package_list_wire,
	pipeline_package_wire,
	pipeline_run_list_wire,
	pipeline_run_start_wire,
	pipeline_run_wire,
	pipeline_stage_event_list_wire,
	pipelines_deleted_wire,
	pipelines_deny_wire,
} from "@devpad/schema/pipelines";
import { try_catch } from "@f0rbit/corpus";
import { and, eq, inArray, isNull, or } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { createMiddleware } from "hono/factory";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { ZodTypeAny } from "zod";
import { pipeline_grant, pipeline_package, project } from "@devpad/schema";
import { pipeline_package_id } from "@devpad/schema/validation";
import type { AppContext } from "../../bindings.js";
import { is_record } from "../../lib/is-record.js";
import { upstream_url } from "../../lib/upstream-url.js";
import { requireAuth } from "../../middleware/auth.js";
import { is_project_scope_denied, project_scope_of } from "../../middleware/scope-guard.js";
import { contentful_status } from "../../utils/response.js";

const app = new Hono<AppContext>();

/* ─── Body sanitizers ─────────────────────────────────────────────
 * The actor identity ALWAYS comes from devpad auth, never from the
 * client: strip client-supplied `user_id` keys from forwarded bodies
 * (the orchestrator keys decisions on them) and override client-supplied
 * `owner_id` ownership claims with the authenticated caller. */

const without_user_id = (body: Record<string, unknown>): Record<string, unknown> => {
	const { user_id: _user_id, ...rest } = body;
	return rest;
};

const without_owner_id = (body: Record<string, unknown>): Record<string, unknown> => {
	const { owner_id: _owner_id, ...rest } = body;
	return rest;
};

const parse_json = (c: Context<AppContext>, text: string, event: string): unknown => {
	const parsed = try_catch(
		() => {
			const raw: unknown = JSON.parse(text);
			return raw;
		},
		(cause) => String(cause),
	);
	if (parsed.ok) return parsed.value;
	if (text !== "") c.get("log")?.warning(event, { error: parsed.error });
	return null;
};

/** The request body as a plain object; a missing / non-object / malformed body reads as `{}`. */
const parse_body = async (c: Context<AppContext>): Promise<Record<string, unknown>> => {
	const body = parse_json(c, await c.req.text(), "pipelines proxy body was not JSON");
	return is_record(body) ? body : {};
};

/* ─── Guards ─────────────────────────────────────────────────────── */

/**
 * Every write reaches an orchestrator that deploys with one Cloudflare
 * account's token, so every non-GET route takes this instead of `requireAuth`.
 */
const requireOperator = createMiddleware<AppContext>(async (c, next) => {
	const user = c.get("user");
	if (!user) return c.json({ error: "Unauthorized" }, 401);
	if (!pipelines.is_operator(pipelines.parse_operator_ids(c.get("config").pipelines_operator_ids), user.id)) {
		c.get("log")?.warning("pipelines_proxy_operator_required", { path: c.req.path, user_id: user.id });
		return c.json({ error: "operator_required" }, 403);
	}
	return next();
});

/**
 * Generalised project-scope guard (task 3.4b): a project-scoped API key may
 * only act on packages whose linked project matches the key's project, and
 * the `check` principal only on its allowlisted projects. Mismatch, or a
 * route with no project at all (e.g. an unlinked package, owner-keyed
 * templates) ⇒ 404, failing closed. Unscoped callers (`project_scope_of`
 * → null) are unaffected.
 */
const guard_project_scope = (c: Context<AppContext>, project_id: string | null): Response | null => {
	if (is_project_scope_denied(project_scope_of(c), project_id)) {
		c.get("log")?.warning("pipelines_proxy_scope_denied", { project_id });
		return c.json({ error: "Not found" }, 404);
	}
	return null;
};

/**
 * The established ownership rule for pipeline packages: the package's
 * `owner_id` matches the caller, OR (when the package is linked to a
 * project) the caller owns that project (core's `doesUserOwnProject`).
 * Not owned and not found are indistinguishable — both 404.
 */
const guard_owned_package = async (c: Context<AppContext>, package_id: string): Promise<Response | null> => {
	const db = c.get("db");
	const user = c.get("user");
	if (!user) return c.json({ error: "Unauthorized" }, 401);

	const pkg_result = await pipelines.get_package(db, package_id);
	if (!pkg_result.ok) {
		c.get("log")?.warning("pipelines_proxy_not_owned", { package_id, user_id: user.id });
		return c.json({ error: "Not found" }, 404);
	}
	const pkg = pkg_result.value;

	const scope_denial = guard_project_scope(c, pkg.project_id);
	if (scope_denial) return scope_denial;

	let owned = pkg.owner_id === user.id;
	if (!owned && pkg.project_id) {
		const ownership = await projects.doesUserOwnProject(db, user.id, pkg.project_id);
		if (ownership.ok && ownership.value) owned = true;
	}
	if (!owned) {
		c.get("log")?.warning("pipelines_proxy_not_owned", { package_id, user_id: user.id });
		return c.json({ error: "Not found" }, 404);
	}
	return null;
};

const guard_owned_run = async (c: Context<AppContext>, run_id: string): Promise<Response | null> => {
	const run_result = await pipelines.get_run(c.get("db"), run_id);
	if (!run_result.ok) {
		c.get("log")?.warning("pipelines_proxy_run_not_found", { run_id, user_id: c.get("user")?.id });
		return c.json({ error: "Not found" }, 404);
	}
	return guard_owned_package(c, run_result.value.package_id);
};

const guard_owned_grant = async (c: Context<AppContext>, grant_id: string): Promise<Response | null> => {
	const db = c.get("db");
	const rows = await db
		.select({ package_id: pipeline_grant.package_id })
		.from(pipeline_grant)
		.where(eq(pipeline_grant.id, grant_id));
	const row = rows.at(0);
	if (!row) {
		c.get("log")?.warning("pipelines_proxy_grant_not_found", { grant_id, user_id: c.get("user")?.id });
		return c.json({ error: "Not found" }, 404);
	}
	return guard_owned_package(c, row.package_id);
};

/** Approvals are human decisions made in the web UI while signed in. */
const guard_human_only = (c: Context<AppContext>): Response | null => {
	if (c.get("auth_channel") !== "user") {
		c.get("log")?.warning("pipelines_proxy_human_required", { path: c.req.path, user_id: c.get("user")?.id });
		return c.json({ error: "human_approval_required" }, 403);
	}
	return null;
};

/**
 * A project-scoped API key may run a package's pipeline but not change where
 * it deploys, who owns it, or move it backwards: those need a signed-in human.
 */
const guard_scoped_key = (c: Context<AppContext>): Response | null =>
	c.get("api_key_project_id") ? guard_human_only(c) : null;

const DEPLOY_TARGET_FIELDS = ["deploy_mode", "external_target", "script_name_overrides", "project_id"];

/* ─── Owned-package id set (unscoped list filtering) ───────────── */

/**
 * Ids of every package the caller may see in unscoped lists: for an
 * unscoped caller, directly owned or linked to a project they own; for a
 * scoped caller (project-scoped API key / `check` principal), packages
 * linked to an in-scope project — packages with NO `project_id` are
 * outside any non-null scope. The orchestrator is a single-tenant
 * bearer-token surface, so unscoped list routes must be filtered here.
 */
const visible_package_ids = async (c: Context<AppContext>, include_archived = false): Promise<Set<string>> => {
	const db = c.get("db");
	const user = c.get("user");
	if (!user) return new Set();

	const project_rows = await db.select({ id: project.id }).from(project).where(eq(project.owner_id, user.id));
	const project_ids = project_rows.map((p) => p.id);

	// A user's project count is unbounded (D1 caps 100 bound params), so the
	// owned set filters via a SUBQUERY instead of an inArray literal list.
	const owned_where =
		project_ids.length > 0
			? or(
					eq(pipeline_package.owner_id, user.id),
					inArray(
						pipeline_package.project_id,
						db.select({ id: project.id }).from(project).where(eq(project.owner_id, user.id)),
					),
				)
			: eq(pipeline_package.owner_id, user.id);
	const scope = project_scope_of(c);
	// inarray-small: `scope` is a scoped key's single project or the check
	// principal's ≤2-entry allowlist — never larger by construction.
	const scoped_where =
		scope === null ? owned_where : and(inArray(pipeline_package.project_id, [...scope]), owned_where);
	const where = include_archived ? scoped_where : and(scoped_where, isNull(pipeline_package.archived_at));
	const rows = await db.select({ id: pipeline_package.id }).from(pipeline_package).where(where);
	return new Set(rows.map((row) => row.id));
};

/** Filter an upstream list (as `unknown`) down to visible-package rows. */
const list_visible_filter =
	(visible: Set<string>, key: string) =>
	(value: unknown): unknown => {
		if (!Array.isArray(value)) return value;
		return value.filter((row: unknown) => {
			if (!is_record(row)) return false;
			const pid = row[key];
			return typeof pid === "string" && visible.has(pid);
		});
	};

/* ─── Forwarding ─────────────────────────────────────────────────── */

/** Relay an already-validated `unknown` JSON value as the response body (no re-typing, no cast). */
const relay_json = (c: Context<AppContext>, value: unknown, status: ContentfulStatusCode): Response =>
	c.body(JSON.stringify(value ?? null), status, { "content-type": "application/json" });

type ForwardOpts = {
	/** Upstream path, one entry per segment — ids go in as their own entry. */
	path: readonly string[];
	method: "GET" | "POST" | "PATCH" | "DELETE";
	/** Final query params for the upstream URL (already sanitized/overridden). */
	query?: Record<string, string>;
	/** Sanitized body object; forwarded as JSON when defined. */
	body?: unknown;
	/** Optional ownership filter applied to an upstream list envelope. */
	filter?: (value: unknown) => unknown;
	/**
	 * Wire schema for the upstream `{ ok: true, value }` value
	 * (verification-hardening 2.2, from `@devpad/schema/pipelines`). When
	 * set, a value that fails the schema is a contract violation: the
	 * proxy answers 502 `pipelines_contract_violation` (route + Zod issue
	 * paths logged, no body dump) instead of passing the broken body
	 * through to a silently-wrong page.
	 */
	value_schema?: ZodTypeAny;
};

/**
 * Forward a request to the orchestrator with devpad's bearer token and the
 * caller's actor identity as explicit headers. Does no auth/ownership of
 * its own beyond `requireAuth` — callers guard first.
 */
const forward_to_pipelines = async (c: Context<AppContext>, opts: ForwardOpts): Promise<Response> => {
	const config = c.get("config");
	const user = c.get("user");
	const api_base = config.pipelines_api_base;
	const token = config.pipelines_token;
	if (!user) return c.json({ error: "Unauthorized" }, 401);
	const upstream_path = `/${opts.path.join("/")}`;
	if (!api_base || !token) {
		c.get("log")?.warning("pipelines_proxy_unconfigured", { upstream_path });
		return c.json({ error: "pipelines_unreachable" }, 503);
	}

	const target = upstream_url(api_base, opts.path);
	if (!target.ok) {
		c.get("log")?.warning("pipelines_proxy_invalid_path", { upstream_path, user_id: user.id });
		return c.json({ error: "Not found" }, 404);
	}
	const url = target.value;
	for (const [key, value] of Object.entries(opts.query ?? {})) {
		if (value !== "") url.searchParams.set(key, value);
	}

	const headers: Record<string, string> = {
		Authorization: `Bearer ${token}`,
		"Content-Type": "application/json",
		"X-Devpad-Actor": user.id,
		"X-Devpad-Actor-Channel": c.get("auth_channel"),
	};

	const fetch_options: RequestInit = { method: opts.method, headers };
	if (opts.method !== "GET" && opts.body !== undefined) {
		fetch_options.body = JSON.stringify(opts.body);
	}

	let upstream: Response;
	try {
		upstream = await fetch(url.toString(), fetch_options);
	} catch (error) {
		c.get("log")?.warning("pipelines_proxy_unreachable", {
			upstream_path,
			error: error instanceof Error ? error.message : String(error),
		});
		return c.json({ error: "pipelines_unreachable" }, 503);
	}

	if (upstream.status === 502 || upstream.status === 503) {
		c.get("log")?.warning("pipelines_proxy_unreachable", {
			upstream_path,
			status: upstream.status,
		});
		return c.json({ error: "pipelines_unreachable" }, 503);
	}
	if (upstream.status === 204) return c.body(null, 204);

	const text = await upstream.text();
	const parsed = parse_json(c, text, "pipelines_proxy_upstream_body_not_json");
	const status = contentful_status(upstream.status);

	if (is_record(parsed) && "ok" in parsed) {
		// Unwrap `{ ok: true, value }` — ApiClient callers expect the raw
		// value (`PipelineRun[]` etc.), not the orchestrator's envelope.
		if (parsed.ok === true) {
			let value: unknown = parsed.value;
			if (opts.value_schema !== undefined) {
				const parsed_value = opts.value_schema.safeParse(value);
				if (!parsed_value.success) {
					const issue_paths = parsed_value.error.issues.map(
						(issue) => `${issue.path.map(String).join(".")}: ${issue.message}`,
					);
					c.get("log")?.warning("pipelines_contract_violation", {
						upstream_path,
						issues: issue_paths,
					});
					return c.json({ error: "pipelines_contract_violation" }, 502);
				}
				value = parsed_value.data;
			}
			return relay_json(c, opts.filter !== undefined ? opts.filter(value) : value, status);
		}
		// `{ ok: false, error: { code, message?, ... } }` → devpad's plain
		// `{ error: "<code>", message }` — the shape ApiClient's error
		// handlers surface to callers.
		const detail = is_record(parsed.error) ? parsed.error : {};
		const rest: Record<string, unknown> = {
			error: typeof detail.code === "string" ? detail.code : "pipelines_error",
		};
		if (typeof detail.message === "string") rest.message = detail.message;
		return c.json(rest, status);
	}

	if (parsed !== null) return relay_json(c, opts.filter !== undefined ? opts.filter(parsed) : parsed, status);
	return c.text(text, status);
};

/* ─── Runs ───────────────────────────────────────────────────────── */

const forward_query = (c: Context<AppContext>): Record<string, string> =>
	Object.fromEntries(new URL(c.req.url).searchParams.entries());

app.post("/runs", requireOperator, async (c) => {
	const body = await parse_body(c);
	const package_id = typeof body.package_id === "string" ? body.package_id : "";
	if (package_id === "") return c.json({ error: "package_id required" }, 400);

	const denied = await guard_owned_package(c, package_id);
	if (denied) return denied;

	return forward_to_pipelines(c, {
		path: ["runs"],
		method: "POST",
		body: without_user_id(body),
		value_schema: pipeline_run_start_wire,
	});
});

/**
 * Unscoped list read: forward the upstream list and drop rows whose
 * package the caller can't see.
 */
app.get("/runs", requireAuth, async (c) => {
	const package_id = c.req.query("package_id");
	if (package_id) {
		const denied = await guard_owned_package(c, package_id);
		if (denied) return denied;
		const query = forward_query(c);
		delete query.package_id;
		return forward_to_pipelines(c, {
			path: ["runs"],
			method: "GET",
			query: { ...query, package_id },
		});
	}
	const filter = list_visible_filter(await visible_package_ids(c), "package_id");
	return forward_to_pipelines(c, {
		path: ["runs"],
		method: "GET",
		query: forward_query(c),
		filter,
		value_schema: pipeline_run_list_wire,
	});
});

app.get("/runs/:id/events", requireAuth, async (c) => {
	const run_id = c.req.param("id");
	const denied = await guard_owned_run(c, run_id);
	if (denied) return denied;
	return forward_to_pipelines(c, {
		path: ["runs", run_id, "events"],
		method: "GET",
		value_schema: pipeline_stage_event_list_wire,
	});
});

app.get("/runs/:id", requireAuth, async (c) => {
	const run_id = c.req.param("id");
	const denied = await guard_owned_run(c, run_id);
	if (denied) return denied;
	return forward_to_pipelines(c, {
		path: ["runs", run_id],
		method: "GET",
		value_schema: pipeline_run_wire,
	});
});

app.post("/runs/:id/events", requireOperator, async (c) => {
	const run_id = c.req.param("id");
	const denied = await guard_owned_run(c, run_id);
	if (denied) return denied;
	const body = await parse_body(c);
	return forward_to_pipelines(c, {
		path: ["runs", run_id, "events"],
		method: "POST",
		body: without_user_id(body),
		value_schema: pipeline_ingest_response_wire,
	});
});

/** Stage approval — HUMAN ONLY (session (`user`) channel). */
app.post("/runs/:id/approve", requireOperator, async (c) => {
	const run_id = c.req.param("id");
	const denied = await guard_owned_run(c, run_id);
	if (denied) return denied;

	const human_denial = guard_human_only(c);
	if (human_denial) return human_denial;

	const body = await parse_body(c);
	return forward_to_pipelines(c, {
		path: ["runs", run_id, "approve"],
		method: "POST",
		body: without_user_id(body),
	});
});

app.post("/runs/:id/cancel", requireOperator, async (c) => {
	const run_id = c.req.param("id");
	const denied = await guard_owned_run(c, run_id);
	if (denied) return denied;
	const body = await parse_body(c);
	return forward_to_pipelines(c, {
		path: ["runs", run_id, "cancel"],
		method: "POST",
		body: without_user_id(body),
	});
});

app.post("/runs/:id/rollback", requireOperator, async (c) => {
	const run_id = c.req.param("id");
	const denied = await guard_owned_run(c, run_id);
	if (denied) return denied;

	const human_denial = guard_scoped_key(c);
	if (human_denial) return human_denial;

	const body = await parse_body(c);
	return forward_to_pipelines(c, {
		path: ["runs", run_id, "rollback"],
		method: "POST",
		body: without_user_id(body),
	});
});

/**
 * Re-dispatch a failed external production dispatch — HUMAN ONLY (session
 * (`user`) channel). Anything other than a genuinely failed dispatch row
 * is a 4xx from the orchestrator; here we only enforce the channel rule
 * and ownership.
 */
app.post("/runs/:id/redispatch", requireOperator, async (c) => {
	const run_id = c.req.param("id");
	const denied = await guard_owned_run(c, run_id);
	if (denied) return denied;

	const human_denial = guard_human_only(c);
	if (human_denial) return human_denial;

	return forward_to_pipelines(c, { path: ["runs", run_id, "redispatch"], method: "POST", body: {} });
});

/** Dispatch ledger read — ownership-checked like every other run route. */
app.get("/runs/:id/dispatches", requireAuth, async (c) => {
	const run_id = c.req.param("id");
	const denied = await guard_owned_run(c, run_id);
	if (denied) return denied;
	return forward_to_pipelines(c, {
		path: ["runs", run_id, "dispatches"],
		method: "GET",
		value_schema: pipeline_dispatch_ledger_wire,
	});
});

/* ─── Grants ─────────────────────────────────────────────────────── */

app.get("/grants", requireAuth, async (c) => {
	const package_id = c.req.query("package_id");
	if (package_id) {
		const denied = await guard_owned_package(c, package_id);
		if (denied) return denied;
		return forward_to_pipelines(c, {
			path: ["grants"],
			method: "GET",
			query: { package_id },
			value_schema: pipeline_grant_list_wire,
		});
	}
	const filter = list_visible_filter(await visible_package_ids(c), "package_id");
	return forward_to_pipelines(c, {
		path: ["grants"],
		method: "GET",
		filter,
		value_schema: pipeline_grant_list_wire,
	});
});

/** Grant approval — HUMAN ONLY (session (`user`) channel). */
app.post("/grants/:id/approve", requireOperator, async (c) => {
	const grant_id = c.req.param("id");
	const denied = await guard_owned_grant(c, grant_id);
	if (denied) return denied;

	const human_denial = guard_human_only(c);
	if (human_denial) return human_denial;

	return forward_to_pipelines(c, {
		path: ["grants", grant_id, "approve"],
		method: "POST",
		body: {},
		value_schema: pipeline_grant_wire,
	});
});

/** Grant denial — HUMAN ONLY (session (`user`) channel). */
app.post("/grants/:id/deny", requireOperator, async (c) => {
	const grant_id = c.req.param("id");
	const denied = await guard_owned_grant(c, grant_id);
	if (denied) return denied;

	const human_denial = guard_human_only(c);
	if (human_denial) return human_denial;

	const body = await parse_body(c);
	const forward_body = typeof body.reason === "string" ? { reason: body.reason } : {};
	return forward_to_pipelines(c, {
		path: ["grants", grant_id, "deny"],
		method: "POST",
		body: forward_body,
		value_schema: pipelines_deny_wire,
	});
});

/* ─── Packages ───────────────────────────────────────────────────── */

app.get("/packages", requireAuth, async (c) => {
	const project_id = c.req.query("project_id");
	const user = c.get("user");
	const include_archived = c.req.query("include_archived") === "true";
	const archived_query: Record<string, string> = include_archived ? { include_archived: "true" } : {};
	if (project_id && user) {
		const scope_denial = guard_project_scope(c, project_id);
		if (scope_denial) return scope_denial;
		const ownership = await projects.doesUserOwnProject(c.get("db"), user.id, project_id);
		if (!ownership.ok || !ownership.value) {
			c.get("log")?.warning("pipelines_proxy_not_owned", { project_id, user_id: user.id });
			return c.json({ error: "Not found" }, 404);
		}
		return forward_to_pipelines(c, {
			path: ["packages"],
			method: "GET",
			query: { project_id, ...archived_query },
			value_schema: pipeline_package_list_wire,
		});
	}
	const filter = list_visible_filter(await visible_package_ids(c, include_archived), "id");
	return forward_to_pipelines(c, {
		path: ["packages"],
		method: "GET",
		query: archived_query,
		filter,
		value_schema: pipeline_package_list_wire,
	});
});

app.get("/packages/:id", requireAuth, async (c) => {
	const package_id = c.req.param("id");
	const denied = await guard_owned_package(c, package_id);
	if (denied) return denied;
	return forward_to_pipelines(c, {
		path: ["packages", package_id],
		method: "GET",
		value_schema: pipeline_package_wire,
	});
});

app.post("/packages", requireOperator, async (c) => {
	const user = c.get("user");
	if (!user) return c.json({ error: "Unauthorized" }, 401);

	const body = await parse_body(c);
	const package_id = pipeline_package_id.safeParse(body.id);
	if (!package_id.success) {
		return c.json({ error: "invalid_body", message: package_id.error.issues[0]?.message }, 400);
	}
	const project_id = typeof body.project_id === "string" ? body.project_id : null;

	const scope_denial = guard_project_scope(c, project_id);
	if (scope_denial) return scope_denial;

	if (project_id) {
		const ownership = await projects.doesUserOwnProject(c.get("db"), user.id, project_id);
		if (!ownership.ok || !ownership.value) {
			c.get("log")?.warning("pipelines_proxy_not_owned", { project_id, user_id: user.id });
			return c.json({ error: "Not found" }, 404);
		}
	}

	return forward_to_pipelines(c, {
		path: ["packages"],
		method: "POST",
		body: { ...without_owner_id(body), owner_id: user.id },
		value_schema: pipeline_package_wire,
	});
});

app.patch("/packages/:id", requireOperator, async (c) => {
	const package_id = c.req.param("id");
	const denied = await guard_owned_package(c, package_id);
	if (denied) return denied;

	const body = await parse_body(c);
	if (DEPLOY_TARGET_FIELDS.some((field) => field in body)) {
		const human_denial = guard_scoped_key(c);
		if (human_denial) return human_denial;
	}
	if (typeof body.project_id === "string") {
		const scope_denial = guard_project_scope(c, body.project_id);
		if (scope_denial) return scope_denial;
		const ownership = await projects.doesUserOwnProject(c.get("db"), c.get("user")?.id ?? "", body.project_id);
		if (!ownership.ok || !ownership.value) {
			c.get("log")?.warning("pipelines_proxy_not_owned", { project_id: body.project_id, user_id: c.get("user")?.id });
			return c.json({ error: "Not found" }, 404);
		}
	}

	return forward_to_pipelines(c, {
		path: ["packages", package_id],
		method: "PATCH",
		body: without_owner_id(body),
		value_schema: pipeline_package_wire,
	});
});

app.delete("/packages/:id", requireOperator, async (c) => {
	const package_id = c.req.param("id");
	const denied = await guard_owned_package(c, package_id);
	if (denied) return denied;

	// Delete + re-create would otherwise change the deploy target.
	const human_denial = guard_scoped_key(c);
	if (human_denial) return human_denial;

	return forward_to_pipelines(c, {
		path: ["packages", package_id],
		method: "DELETE",
		value_schema: pipelines_deleted_wire,
	});
});

/** Archive and unarchive: same ownership and scoped-key rules as DELETE. */
for (const action of ["archive", "unarchive"] as const) {
	app.post(`/packages/:id/${action}`, requireOperator, async (c) => {
		const package_id = c.req.param("id");
		const denied = await guard_owned_package(c, package_id);
		if (denied) return denied;

		const human_denial = guard_scoped_key(c);
		if (human_denial) return human_denial;

		return forward_to_pipelines(c, {
			path: ["packages", package_id, action],
			method: "POST",
			body: {},
			value_schema: pipeline_package_wire,
		});
	});
}

/* ─── Analysis templates + OIDC trust ───────────────────────────── */

/**
 * Template + trust-policy operations are keyed by `owner_id` in every
 * upstream body/query. The proxy always overrides it with the
 * authenticated caller — clients can never read or write someone else's
 * rows. Project-scoped callers fail closed (no project linkage here),
 * which is what `guard_project_scope(c, null)` expresses.
 */

const owner_override_query = (c: Context<AppContext>): Record<string, string> => ({
	owner_id: c.get("user")?.id ?? "",
});

const guard_owner_scoped = async (c: Context<AppContext>): Promise<Response | null> => guard_project_scope(c, null);

app.get("/analysis-templates", requireAuth, async (c) => {
	const denied = await guard_owner_scoped(c);
	if (denied) return denied;
	return forward_to_pipelines(c, {
		path: ["analysis-templates"],
		method: "GET",
		query: owner_override_query(c),
		value_schema: pipeline_analysis_template_list_wire,
	});
});

app.get("/analysis-templates/:id", requireAuth, async (c) => {
	const denied = await guard_owner_scoped(c);
	if (denied) return denied;
	return forward_to_pipelines(c, {
		path: ["analysis-templates", c.req.param("id")],
		method: "GET",
		query: owner_override_query(c),
		value_schema: pipeline_analysis_template_wire,
	});
});

app.post("/analysis-templates", requireOperator, async (c) => {
	const denied = await guard_owner_scoped(c);
	if (denied) return denied;
	const user = c.get("user");
	if (!user) return c.json({ error: "Unauthorized" }, 401);
	const body = await parse_body(c);
	return forward_to_pipelines(c, {
		path: ["analysis-templates"],
		method: "POST",
		body: { ...without_owner_id(body), owner_id: user.id },
		value_schema: pipeline_analysis_template_wire,
	});
});

app.patch("/analysis-templates/:id", requireOperator, async (c) => {
	const denied = await guard_owner_scoped(c);
	if (denied) return denied;
	const user = c.get("user");
	if (!user) return c.json({ error: "Unauthorized" }, 401);
	const body = await parse_body(c);
	return forward_to_pipelines(c, {
		path: ["analysis-templates", c.req.param("id")],
		method: "PATCH",
		body: { ...without_owner_id(body), owner_id: user.id },
		value_schema: pipeline_analysis_template_wire,
	});
});

app.delete("/analysis-templates/:id", requireOperator, async (c) => {
	const denied = await guard_owner_scoped(c);
	if (denied) return denied;
	return forward_to_pipelines(c, {
		path: ["analysis-templates", c.req.param("id")],
		method: "DELETE",
		query: owner_override_query(c),
		value_schema: pipelines_deleted_wire,
	});
});

app.get("/oidc-trust", requireAuth, async (c) => {
	const denied = await guard_owner_scoped(c);
	if (denied) return denied;
	return forward_to_pipelines(c, {
		path: ["oidc-trust"],
		method: "GET",
		query: owner_override_query(c),
		value_schema: pipeline_oidc_trust_list_wire,
	});
});

app.get("/oidc-trust/:id", requireAuth, async (c) => {
	const denied = await guard_owner_scoped(c);
	if (denied) return denied;
	return forward_to_pipelines(c, {
		path: ["oidc-trust", c.req.param("id")],
		method: "GET",
		query: owner_override_query(c),
		value_schema: pipeline_oidc_trust_wire,
	});
});

app.post("/oidc-trust", requireOperator, async (c) => {
	const denied = await guard_owner_scoped(c);
	if (denied) return denied;
	const user = c.get("user");
	if (!user) return c.json({ error: "Unauthorized" }, 401);
	const body = await parse_body(c);
	return forward_to_pipelines(c, {
		path: ["oidc-trust"],
		method: "POST",
		body: { ...without_owner_id(body), owner_id: user.id },
		value_schema: pipeline_oidc_trust_wire,
	});
});

app.patch("/oidc-trust/:id", requireOperator, async (c) => {
	const denied = await guard_owner_scoped(c);
	if (denied) return denied;
	const user = c.get("user");
	if (!user) return c.json({ error: "Unauthorized" }, 401);
	const body = await parse_body(c);
	return forward_to_pipelines(c, {
		path: ["oidc-trust", c.req.param("id")],
		method: "PATCH",
		body: { ...without_owner_id(body), owner_id: user.id },
		value_schema: pipeline_oidc_trust_wire,
	});
});

app.delete("/oidc-trust/:id", requireOperator, async (c) => {
	const denied = await guard_owner_scoped(c);
	if (denied) return denied;
	return forward_to_pipelines(c, {
		path: ["oidc-trust", c.req.param("id")],
		method: "DELETE",
		query: owner_override_query(c),
		value_schema: pipelines_deleted_wire,
	});
});

export default app;
