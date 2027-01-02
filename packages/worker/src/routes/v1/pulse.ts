import { projects } from "@devpad/core/services";
import { try_catch, try_catch_async } from "@f0rbit/corpus";
import type { Context } from "hono";
import { Hono } from "hono";
import { z } from "zod";
import type { AppContext } from "../../bindings.js";
import { upstream_url } from "../../lib/upstream-url.js";
import { requireAuth } from "../../middleware/auth.js";
import {
	is_project_scope_denied,
	PULSE_KEY_SCOPES,
	project_scope_of,
	require_key_scope,
} from "../../middleware/scope-guard.js";
import { contentful_status } from "../../utils/response.js";

const app = new Hono<AppContext>();

app.use("*", async (c, next) => {
	await next();
	if (c.res.headers.get("Cache-Control")?.startsWith("private")) return;
	c.header("Cache-Control", "private, no-store");
});
app.use("*", require_key_scope(PULSE_KEY_SCOPES));

type ForwardOpts = {
	/** Upstream path, one entry per segment — ids go in as their own entry. */
	path: readonly string[];
	method?: "GET" | "POST" | "PATCH" | "DELETE";
	/** Forward the inbound query string verbatim. Useful for read endpoints
	 * that accept arbitrary filter params we don't want to enumerate. */
	forward_query?: boolean;
	/** Extra query params merged AFTER the inbound forward (caller wins). */
	extra_query?: Record<string, string>;
};

/**
 * Pass an upstream pulse response through verbatim (status + body). The proxy
 * never interprets the body, so it relays the text rather than re-serialising
 * an `unknown` parse; content-type is normalised to JSON-or-text as before.
 */
const relay_upstream = async (c: Context<AppContext>, response: Response): Promise<Response> => {
	if (response.status === 204) return c.body(null, 204);
	const is_json = (response.headers.get("content-type") ?? "").includes("application/json");
	const text = await response.text();
	return c.body(text, contentful_status(response.status), {
		"content-type": is_json ? "application/json" : "text/plain; charset=UTF-8",
	});
};

/**
 * Forward a request to the pulse worker with devpad's internal API key. The
 * caller is responsible for ownership checks BEFORE invoking this — `forward_to_pulse`
 * does no auth of its own beyond stamping the upstream Bearer header.
 */
const forward_to_pulse = async (c: Context<AppContext>, opts: ForwardOpts): Promise<Response> => {
	const config = c.get("config");
	const pulse_api_base = config.pulse_api_base;
	const pulse_internal_key = config.pulse_internal_key;

	if (!pulse_api_base || !pulse_internal_key) {
		return c.json({ error: "Pulse integration not configured" }, 503);
	}

	const method = opts.method ?? "GET";
	const pulse_path = `/${opts.path.join("/")}`;
	const target = upstream_url(pulse_api_base, opts.path);
	if (!target.ok) {
		c.get("log")?.warning("pulse_proxy_invalid_path", { pulse_path });
		return c.json({ error: "Not found" }, 404);
	}
	const url = target.value;

	if (opts.forward_query) {
		const inbound = c.req.query();
		for (const [key, value] of Object.entries(inbound)) {
			url.searchParams.set(key, value);
		}
	}
	for (const [key, value] of Object.entries(opts.extra_query ?? {})) {
		url.searchParams.set(key, value);
	}

	const headers: Record<string, string> = {
		Authorization: `Bearer ${pulse_internal_key}`,
		"Content-Type": "application/json",
	};
	const fetch_options: RequestInit = { method, headers };

	if (method !== "GET") {
		const body_text = await c.req.text();
		if (body_text.length > 0) fetch_options.body = body_text;
	}

	let response: Response;
	try {
		response = await fetch(url.toString(), fetch_options);
	} catch (error) {
		c.get("log")?.warning("pulse_proxy_unreachable", {
			pulse_path,
			error: error instanceof Error ? error.message : String(error),
		});
		return c.json({ error: "pulse_unreachable" }, 503);
	}

	if (response.status === 502 || response.status === 503) {
		c.get("log")?.warning("pulse_proxy_unreachable", { pulse_path });
		return c.json({ error: "pulse_unreachable" }, 503);
	}

	return relay_upstream(c, response);
};

const project_body = z.object({ project_id: z.string().optional() });

/** Read a JSON request body once: the raw text (forwarded verbatim) plus its `project_id`, if any. */
const read_project_body = async (c: Context<AppContext>): Promise<{ text: string; project_id: string | undefined }> => {
	const text = await c.req.text();
	const parsed = try_catch(
		() => {
			const raw: unknown = JSON.parse(text);
			return raw;
		},
		(cause) => String(cause),
	);
	if (!parsed.ok && text !== "") {
		c.get("log")?.warning("pulse admin request body was not JSON", { error: parsed.error });
	}
	const body = parsed.ok ? project_body.safeParse(parsed.value) : null;
	return { text, project_id: body?.success ? body.data.project_id : undefined };
};

const project_param = (c: Context<AppContext>): string | null => c.req.param("project_id") ?? null;

/**
 * Generalised project-scope guard (task 3.4b): a project-scoped API key or
 * the `check` principal may only touch pulse data of its in-scope
 * projects. Outside scope — or a route with no project to match against
 * (fail closed) — is 404, never 403.
 */
const guard_project_scope = (c: Context<AppContext>, project_id: string | null | undefined): Response | null => {
	if (!is_project_scope_denied(project_scope_of(c), project_id)) return null;
	c.get("log")?.warning("pulse_proxy_scope_denied", { project_id });
	return c.json({ error: "Not found" }, 404);
};

const guard_project_owner = async (c: Context<AppContext>, project_id: string): Promise<Response | null> => {
	const db = c.get("db");
	const user = c.get("user");
	if (!user) return c.json({ error: "Unauthorized" }, 401);

	const scope_denial = guard_project_scope(c, project_id);
	if (scope_denial) return scope_denial;

	const ownership = await projects.doesUserOwnProject(db, user.id, project_id);
	if (!ownership.ok || !ownership.value) {
		c.get("log")?.warning("pulse_proxy_forbidden", { project_id, user_id: user.id });
		return c.json({ error: "Forbidden" }, 403);
	}
	return null;
};

const subscription_project = z.object({ project_id: z.string() });

/**
 * Pulse sees every subscription as owned by devpad's one internal key, so
 * per-user access has to be decided here: look up the subscription's project
 * and require the caller to own it. Missing and not-yours are both 404.
 */
const guard_owned_sub = async (c: Context<AppContext>, id: string): Promise<Response | null> => {
	const config = c.get("config");
	const user = c.get("user");
	if (!user) return c.json({ error: "Unauthorized" }, 401);
	if (!config.pulse_api_base || !config.pulse_internal_key) {
		return c.json({ error: "Pulse integration not configured" }, 503);
	}

	const target = upstream_url(config.pulse_api_base, ["admin", "subs", id]);
	if (!target.ok) return c.json({ error: "Not found" }, 404);

	const headers = { Authorization: `Bearer ${config.pulse_internal_key}` };
	const found = await try_catch_async(
		async () => {
			const response = await fetch(target.value.toString(), { headers });
			if (!response.ok) return { status: response.status, sub: null };
			return { status: response.status, sub: subscription_project.safeParse(await response.json()) };
		},
		(cause) => String(cause),
	);
	if (!found.ok || found.value.status >= 500) {
		c.get("log")?.warning("pulse_proxy_unreachable", { pulse_path: "/admin/subs/:id" });
		return c.json({ error: "pulse_unreachable" }, 503);
	}

	const { sub } = found.value;
	if (!sub?.success) return c.json({ error: "Not found" }, 404);

	const ownership = await projects.doesUserOwnProject(c.get("db"), user.id, sub.data.project_id);
	if (!ownership.ok || !ownership.value) {
		c.get("log")?.warning("pulse_proxy_forbidden", { project_id: sub.data.project_id, user_id: user.id });
		return c.json({ error: "Not found" }, 404);
	}
	return null;
};

/* --------------------------------------------------------------------- reads */

/** Reports are per-user data: never store them in a shared cache. */
const REPORT_CACHE = "private, max-age=60";

app.get("/summary/:project_id", requireAuth, async (c) => {
	const project_id = project_param(c);
	if (!project_id) return c.json({ error: "Project ID required" }, 400);

	const guard = await guard_project_owner(c, project_id);
	if (guard) return guard;

	c.header("Cache-Control", REPORT_CACHE);
	return forward_to_pulse(c, { path: ["summary", project_id], forward_query: true });
});

app.get("/events/:project_id", requireAuth, async (c) => {
	const project_id = project_param(c);
	if (!project_id) return c.json({ error: "Project ID required" }, 400);

	const guard = await guard_project_owner(c, project_id);
	if (guard) return guard;

	return forward_to_pulse(c, { path: ["events", project_id], forward_query: true });
});

app.get("/errors/:project_id", requireAuth, async (c) => {
	const project_id = project_param(c);
	if (!project_id) return c.json({ error: "Project ID required" }, 400);

	const guard = await guard_project_owner(c, project_id);
	if (guard) return guard;

	c.header("Cache-Control", REPORT_CACHE);
	return forward_to_pulse(c, { path: ["errors", project_id], forward_query: true });
});

app.get("/logs/:project_id", requireAuth, async (c) => {
	const project_id = project_param(c);
	if (!project_id) return c.json({ error: "Project ID required" }, 400);

	const guard = await guard_project_owner(c, project_id);
	if (guard) return guard;

	return forward_to_pulse(c, { path: ["logs", project_id], forward_query: true });
});

app.get("/latency/:project_id", requireAuth, async (c) => {
	const project_id = project_param(c);
	if (!project_id) return c.json({ error: "Project ID required" }, 400);

	const guard = await guard_project_owner(c, project_id);
	if (guard) return guard;

	c.header("Cache-Control", REPORT_CACHE);
	return forward_to_pulse(c, { path: ["latency", project_id], forward_query: true });
});

/* ----------------------------------------------------------- subs management */

app.get("/admin/subs", requireAuth, async (c) => {
	const project_id = c.req.query("project_id");
	if (!project_id) return c.json({ error: "Project ID required" }, 400);

	const guard = await guard_project_owner(c, project_id);
	if (guard) return guard;

	return forward_to_pulse(c, { path: ["admin", "subs"], extra_query: { project_id } });
});

app.get("/admin/subs/:id", requireAuth, async (c) => {
	const user = c.get("user");
	if (!user) return c.json({ error: "Unauthorized" }, 401);

	// No project to match against — fail closed for scoped callers.
	const scope_denial = guard_project_scope(c, null);
	if (scope_denial) return scope_denial;

	const id = c.req.param("id");
	const denied = await guard_owned_sub(c, id);
	if (denied) return denied;
	return forward_to_pulse(c, { path: ["admin", "subs", id] });
});

app.post("/admin/subs", requireAuth, async (c) => {
	const { text, project_id } = await read_project_body(c);
	if (!project_id) return c.json({ error: "Project ID required in body" }, 400);

	const guard = await guard_project_owner(c, project_id);
	if (guard) return guard;

	const config = c.get("config");
	if (!config.pulse_api_base || !config.pulse_internal_key) {
		return c.json({ error: "Pulse integration not configured" }, 503);
	}

	let response: Response;
	try {
		response = await fetch(`${config.pulse_api_base}/admin/subs`, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${config.pulse_internal_key}`,
				"Content-Type": "application/json",
			},
			body: text,
		});
	} catch (error) {
		c.get("log")?.warning("pulse_proxy_unreachable", {
			error: error instanceof Error ? error.message : String(error),
		});
		return c.json({ error: "pulse_unreachable" }, 503);
	}

	if (response.status === 502 || response.status === 503) return c.json({ error: "pulse_unreachable" }, 503);
	return relay_upstream(c, response);
});

app.patch("/admin/subs/:id", requireAuth, async (c) => {
	const user = c.get("user");
	if (!user) return c.json({ error: "Unauthorized" }, 401);
	const scope_denial = guard_project_scope(c, null);
	if (scope_denial) return scope_denial;
	const id = c.req.param("id");
	const denied = await guard_owned_sub(c, id);
	if (denied) return denied;
	return forward_to_pulse(c, { path: ["admin", "subs", id], method: "PATCH" });
});

app.delete("/admin/subs/:id", requireAuth, async (c) => {
	const user = c.get("user");
	if (!user) return c.json({ error: "Unauthorized" }, 401);
	const scope_denial = guard_project_scope(c, null);
	if (scope_denial) return scope_denial;
	const id = c.req.param("id");
	const denied = await guard_owned_sub(c, id);
	if (denied) return denied;
	return forward_to_pulse(c, { path: ["admin", "subs", id], method: "DELETE" });
});

/* --------------------------------------------------------- ingest key admin */

app.post("/admin/keys", requireAuth, async (c) => {
	const { text, project_id } = await read_project_body(c);
	if (!project_id) return c.json({ error: "Project ID required in body" }, 400);

	const guard = await guard_project_owner(c, project_id);
	if (guard) return guard;

	const config = c.get("config");
	if (!config.pulse_api_base || !config.pulse_internal_key) {
		return c.json({ error: "Pulse integration not configured" }, 503);
	}

	let response: Response;
	try {
		response = await fetch(`${config.pulse_api_base}/admin/keys`, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${config.pulse_internal_key}`,
				"Content-Type": "application/json",
			},
			body: text,
		});
	} catch (error) {
		c.get("log")?.warning("pulse_proxy_unreachable", {
			error: error instanceof Error ? error.message : String(error),
		});
		return c.json({ error: "pulse_unreachable" }, 503);
	}

	if (response.status === 502 || response.status === 503) return c.json({ error: "pulse_unreachable" }, 503);
	return relay_upstream(c, response);
});

app.get("/admin/keys", requireAuth, async (c) => {
	const project_id = c.req.query("project_id");
	if (!project_id) return c.json({ error: "Project ID required" }, 400);

	const guard = await guard_project_owner(c, project_id);
	if (guard) return guard;

	return forward_to_pulse(c, { path: ["admin", "keys"], extra_query: { project_id } });
});

app.delete("/admin/keys/:id", requireAuth, async (c) => {
	const project_id = c.req.query("project_id");
	if (!project_id) return c.json({ error: "Project ID required in query" }, 400);

	const guard = await guard_project_owner(c, project_id);
	if (guard) return guard;

	const id = c.req.param("id");
	return forward_to_pulse(c, { path: ["admin", "keys", id], method: "DELETE", extra_query: { project_id } });
});

export default app;
