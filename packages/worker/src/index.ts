import { createSessionCookie, getSessionCookieName, validateSession } from "@devpad/core/auth";
import { CHECK_SESSION_SCOPE, CHECK_SESSION_SENTINEL } from "@devpad/schema/contracts";
import { graph, hooks, pipelines } from "@devpad/core/services";
import {
	type ActionExecutor,
	CFQueueProvider,
	compose_executors,
	operator_only,
	delivery_disposition,
	type DispatchProvider,
	InMemoryDispatcher,
	PipelineActionExecutor,
	process_task_event,
	VaultActionExecutor,
	WebhookActionExecutor,
} from "@devpad/core/services/hooks";
import type { AppContext as BlogAppContext } from "@devpad/core/services/blog";
import type { AppContext as MediaAppContext } from "@devpad/core/services/media";
import { createMediaContext, createProviderFactory, handleCron } from "@devpad/core/services/media";
import type { Bindings } from "@devpad/schema/bindings";
import { createD1Database } from "@devpad/schema/database/d1";
import type { Database } from "@devpad/schema/database/types";
import type { Backend } from "@f0rbit/corpus";
import { create_cloudflare_backend } from "@f0rbit/corpus/cloudflare";
import { createPulse } from "@f0rbit/pulse-client";
import { pulseTracing } from "@f0rbit/pulse-client/hono";
import { make_log, noop_log } from "./lib/log.js";
import type { GitHubAppProvider } from "@devpad/core/services/github/app-provider";
import { http_github_app_provider } from "@devpad/core/services/github/app-provider";
import { purge_unclaimed } from "@devpad/core/services/github/installations";
import { rate_recorder, reconcile_tick } from "@devpad/core/services/github/reconcile";
import { github_app_setting } from "./env-schema.js";
import { strip_internal_auth_headers } from "./lib/strip-internal-headers.js";
import { cached_introspect, rpc_session_introspector, type SessionIntrospector } from "./lib/session-introspector.js";
import { corpus_r2 } from "./corpus-r2.js";
import { Hono } from "hono";
import { cors } from "hono/cors";
import type { AppConfig, AppContext, OAuthSecrets } from "./bindings.js";
import { createAuthMiddleware } from "./middleware/auth.js";
import { checkPrincipalMiddleware, resolve_check_principal } from "./middleware/check-principal.js";
import { configMiddleware } from "./middleware/config.js";
import { validate_env } from "./env-schema.js";
import { unifiedContextMiddleware } from "./middleware/context.js";
import { dbMiddleware } from "./middleware/db.js";
import { requestContextMiddleware } from "./middleware/request-context.js";
import authRoutes from "./routes/auth.js";
import blogRoutes from "./routes/v1/blog/index.js";
import v1Routes from "./routes/v1/index.js";
import { authRoutes as mediaAuthRoutes } from "./routes/v1/media/auth.js";
import mediaRoutes from "./routes/v1/media/index.js";
import type { MediaOAuthProvider } from "./routes/v1/media/oauth-provider.js";
import { cookieConfig } from "./utils/cookies.js";

export type ApiOptions = {
	db?: Database;
	blogContext?: BlogAppContext;
	mediaContext?: MediaAppContext;
	config?: AppConfig;
	oauth_secrets?: OAuthSecrets;
	/**
	 * v2.4 (task A3.3) — injected the same way `db`/`config` are for the bun
	 * dev/test path (`dev.ts`), which never has real `c.env` bindings.
	 * Undefined in the real Workers runtime, where `c.env.HOOKS_QUEUE` is
	 * always resolvable instead.
	 */
	dispatch?: DispatchProvider;
	/** v2.4 (task A4.1) — same injection pattern as `dispatch`; see `bindings.ts`. */
	docsBackend?: Backend;
	/**
	 * phase 3 (task 3.4a) — the `SessionIntrospector` behind the read-only
	 * `check` principal, injected the same way `db`/`config` are for the bun
	 * dev/test path (`dev.ts`), which never has real `c.env`. Undefined in
	 * the real Workers runtime, where the `PIPELINES_SESSIONS` service
	 * binding is resolved per request instead.
	 */
	session_introspector?: SessionIntrospector;
	/**
	 * Media OAuth token exchange + user fetch, injected the same way as
	 * `dispatch` (an in-memory fake in tests, so the network guard holds).
	 * Undefined in the real Workers runtime → the HTTP implementation.
	 */
	media_oauth?: MediaOAuthProvider;
	/**
	 * devpad-inbox (task 1.2) — the GitHub App provider, injected the same
	 * way `media_oauth` is (the in-memory fake in tests). Undefined in the
	 * real Workers runtime → the HTTP implementation built from
	 * `config.github_app`.
	 */
	github_app_provider?: GitHubAppProvider;
};

type AstroHandler = {
	fetch: (request: Request, env: Record<string, unknown>, ctx: ExecutionContext) => Promise<Response>;
};

type UnifiedHandlers = {
	devpad: AstroHandler;
	blog: AstroHandler;
	media: AstroHandler;
};

const isApiRequest = (path: string) => path.startsWith("/api/") || path === "/health";

export const createApi = (options?: ApiOptions) => {
	const app = new Hono<AppContext>();

	app.use("*", requestContextMiddleware());

	app.use(
		"/api/*",
		cors({
			origin: (origin) => {
				if (!origin) return origin;
				const allowed = [
					"http://localhost:4321",
					"http://localhost:3000",
					"http://localhost:3001",
					"http://localhost:3002",
					"http://localhost:3003",
				];
				if (allowed.includes(origin)) return origin;
				if (origin.endsWith(".devpad.tools") || origin === "https://devpad.tools") return origin;
				if (origin.endsWith(".workers.dev") || origin.endsWith(".pages.dev")) return origin;
				return null;
			},
			allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
			allowHeaders: ["Content-Type", "Authorization", "Auth-Token"],
			credentials: true,
		}),
	);

	if (options?.db) {
		const injected_db = options.db;
		app.use("*", async (c, next) => {
			c.set("db", injected_db);
			await next();
		});
	} else {
		app.use("*", dbMiddleware);
	}

	if (options?.config && options.oauth_secrets) {
		const injected_config = options.config;
		const injected_secrets = options.oauth_secrets;
		app.use("*", async (c, next) => {
			c.set("config", injected_config);
			c.set("oauth_secrets", injected_secrets);
			await next();
		});
	} else {
		app.use("*", configMiddleware);
	}

	// Pulse instrumentation. Created per request because Workers isolates are
	// short-lived; we extend with waitUntil so the debounced flush completes
	// before the worker terminates (otherwise queued events are lost).
	app.use("*", async (c, next) => {
		const config = c.get("config");
		if (!config.pulse_api_base || !config.pulse_devpad_ingest_key || !config.devpad_project_id) {
			c.set("log", noop_log);
			await next();
			return;
		}
		const pulse = createPulse({
			project_id: config.devpad_project_id,
			ingest_key: config.pulse_devpad_ingest_key,
			endpoint: config.pulse_api_base,
			release: config.git_sha,
		});
		c.set("pulse", pulse);
		c.set("log", make_log(pulse));
		await pulseTracing({ pulse })(c, next);
		try {
			c.executionCtx.waitUntil(pulse.flush());
		} catch (error) {
			// executionCtx unavailable in some local/test contexts — skip waitUntil.
			c.get("log")?.debug("executionCtx unavailable, skipping pulse flush waitUntil", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	});

	// Capture uncaught errors from route handlers via pulse + structured response.
	// ONE capture path: `log.error` captures to pulse itself (`emit_error`); the
	// previous direct `pulse.captureError` here captured the SAME error a second
	// time, and both copies carried Drizzle's full SQL + params (~11 KB pulse
	// batches, 413'd at the ingest cap — see /tmp/pulse-flush/NOTES.md).
	app.onError((err, c) => {
		c.get("log")?.error("unhandled error", err, { method: c.req.method, path: c.req.path });
		const pulse = c.get("pulse");
		if (pulse) {
			try {
				c.executionCtx.waitUntil(pulse.flush());
			} catch (error) {
				c.get("log")?.debug("executionCtx unavailable, skipping onError flush waitUntil", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		return c.json({ error: "Internal server error" }, 500);
	});

	// v2.4 (task A3.3/A3.4) — resolve the dispatch provider BEFORE the route
	// runs (so `/tasks/:id/done` etc. can force an immediate attempt via
	// `c.get("dispatch")`), then drain every pending outbox row after.
	// `options.dispatch` is only ever set by the bun dev/test path
	// (`dev.ts`), which has no real `c.env` bindings — mirrors how
	// `db`/`config` are injected there. The real Workers runtime always
	// falls through to `c.env.HOOKS_QUEUE`.
	app.use("*", async (c, next) => {
		// Liveness check must stay independent of the DB — no outbox drain here.
		if (c.req.path === "/health") return next();

		const db = c.get("db");
		const dispatch =
			options?.dispatch ??
			(c.env.HOOKS_QUEUE
				? new CFQueueProvider(c.env.HOOKS_QUEUE)
				: new InMemoryDispatcher(async (message) => {
						const executor = buildHookExecutor(c.env, db);
						const result = await process_task_event(db, { pulse: c.get("pulse"), executor }, message.event_id);
						if (!result.ok) console.error("[worker] hook dispatch failed:", result.error);
					}));
		c.set("dispatch", dispatch);

		await next();

		const drain_task = hooks.drain_pending_events(db, dispatch);
		try {
			c.executionCtx.waitUntil(drain_task);
		} catch (error) {
			c.get("log")?.debug("executionCtx unavailable, awaiting outbox drain inline", {
				error: error instanceof Error ? error.message : String(error),
			});
			await drain_task;
		}
	});

	// v2.4 (task A4.1) — resolved once per request, same pattern as `dispatch`
	// above. `/health` never touches the DB or any binding, so this runs
	// unconditionally without risking the liveness check.
	app.use("*", async (c, next) => {
		const backend =
			options?.docsBackend ??
			(c.env.DB && c.env.DOCS_CORPUS_BUCKET
				? create_cloudflare_backend({ d1: c.env.DB, r2: corpus_r2(c.env.DOCS_CORPUS_BUCKET) })
				: undefined);
		if (backend) c.set("docsBackend", backend);
		await next();
	});

	if (options?.media_oauth) {
		const injected_media_oauth = options.media_oauth;
		app.use("*", async (c, next) => {
			c.set("media_oauth", injected_media_oauth);
			await next();
		});
	}

	// devpad-inbox (task 1.2) — the GitHub App provider seam, injected the
	// same way `media_oauth` is for the bun dev/test path. Undefined in the
	// real Workers runtime; routes fall back to building the HTTP provider
	// from `config.github_app` (or 501 `github_app_not_configured`).
	if (options?.github_app_provider) {
		const injected_github_app_provider = options.github_app_provider;
		app.use("*", async (c, next) => {
			c.set("github_app_provider", injected_github_app_provider);
			await next();
		});
	}

	app.use("*", createAuthMiddleware({ session_introspector: options?.session_introspector }));
	// phase 3 (task 3.4a) — deny-by-default enforcement for the check
	// principal: read-only, allowlisted GET routes only. Runs before any
	// route handler sees the request.
	app.use("*", checkPrincipalMiddleware);
	if (options?.blogContext && options.mediaContext) {
		const blog_ctx = options.blogContext;
		const media_ctx = options.mediaContext;
		app.use("*", async (c, next) => {
			c.set("blogContext", blog_ctx);
			c.set("mediaContext", media_ctx);
			await next();
		});
	} else {
		app.use("*", unifiedContextMiddleware);
	}

	app.get("/health", (c) => {
		// phase 3 (task 3.1a) — the unauthenticated config-health surface:
		// binding NAMES only, never values, with 503 when a required binding
		// is absent so deploy-time smoke fails loudly instead of silently.
		const check = validate_env(c.env);
		return c.json(
			{
				status: check.ok ? "ok" : "degraded",
				timestamp: new Date().toISOString(),
				config_ok: check.ok,
				missing: check.missing,
			},
			check.ok ? 200 : 503,
		);
	});

	app.route("/api/auth", authRoutes);
	app.route("/api/auth/platforms", mediaAuthRoutes);

	app.route("/api/v1", v1Routes);
	app.route("/api/v1/blog", blogRoutes);
	app.route("/api/v1", mediaRoutes);

	return app;
};

const hostnameFor = (request: Request) => {
	const host = request.headers.get("host") || new URL(request.url).host;
	return host.toLowerCase();
};

function parseCookie(request: Request, name: string): string | undefined {
	const header = request.headers.get("cookie");
	if (!header) return undefined;
	const match = header.match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`));
	return match?.[1];
}

type OpenDb = (env: Bindings) => Database | undefined;

const openD1: OpenDb = (env) => (env.DB ? createD1Database(env.DB) : undefined);

/** `request` MUST already have been through `strip_internal_auth_headers`. */
async function resolveAuth(
	request: Request,
	env: Bindings,
	open_db: OpenDb,
	session_introspector: SessionIntrospector | undefined,
): Promise<{ request: Request; session_cookie?: string }> {
	const db = open_db(env);
	if (!db) return { request };

	const auth_header = request.headers.get("Authorization");
	if (
		auth_header?.startsWith("Session ") &&
		session_introspector &&
		(request.method === "GET" || request.method === "HEAD")
	) {
		const result = await cached_introspect(session_introspector, auth_header.slice("Session ".length));
		// An expired / wrong-scope / unintrospectable session renders
		// anonymously; the API-side middleware answers the 401 for API calls.
		if (!result.active || !result.scope.includes(CHECK_SESSION_SCOPE)) return { request };
		const principal = await resolve_check_principal(db, env.ENVIRONMENT);
		if (!principal) return { request };

		const headers = new Headers(request.headers);
		headers.set("X-Auth-User", JSON.stringify(principal.user));
		// The sentinel session id `getServerApiClient` keys the Session
		// forwarding on (never a real cookie value, so clients can't forge
		// it — the strip above removed any inbound copy).
		headers.set("X-Auth-Session-Id", CHECK_SESSION_SENTINEL);

		const authed = new Request(request, { headers });
		return { request: authed };
	}

	const session_id = parseCookie(request, getSessionCookieName());
	if (!session_id) return { request };

	const result = await validateSession(db, session_id);
	if (!result.ok) {
		return { request };
	}

	const headers = new Headers(request.headers);
	headers.set(
		"X-Auth-User",
		JSON.stringify({
			id: result.value.user.id,
			github_id: result.value.user.github_id,
			name: result.value.user.name,
			task_view: result.value.user.task_view,
		}),
	);
	headers.set("X-Auth-Session-Id", result.value.session.id);

	const authed = new Request(request, { headers });
	const session_cookie = result.value.session.fresh
		? createSessionCookie(result.value.session.id, cookieConfig(env.ENVIRONMENT))
		: undefined;

	return { request: authed, session_cookie };
}

/**
 * v2.4 (task A3.4) — composes the real webhook/pipeline/vault executors
 * straight from Cloudflare bindings — usable both from the real Workers
 * runtime (`c.env`) and the `queue()` handler's own `env` param, which is
 * why this reads `Bindings` rather than the per-request `AppConfig` (bun
 * dev/tests never reach this function at all; they use `dev.ts`'s injected
 * `ApiOptions.dispatch` instead, see `createApi()`). `pipeline`/`vault` are
 * omitted (permanent-failure, not silently no-op) when their config/binding
 * isn't present — see each executor's own module doc for why that's the
 * right failure mode.
 */
export function buildHookExecutor(env: Bindings, db: Database): ActionExecutor {
	const webhook = WebhookActionExecutor({ encryption_key: env.ENCRYPTION_KEY });
	const pipeline =
		env.PIPELINES_API_BASE && env.PIPELINES_TOKEN
			? PipelineActionExecutor({ orchestrator_base: env.PIPELINES_API_BASE, token: env.PIPELINES_TOKEN, db })
			: undefined;
	const vault = env.VAULT_GITHUB
		? VaultActionExecutor({ vault_github: env.VAULT_GITHUB, environment: env.ENVIRONMENT })
		: undefined;
	const operators = pipelines.parse_operator_ids(env.PIPELINES_OPERATOR_IDS);
	return compose_executors({
		webhook,
		pipeline: pipeline && operator_only(db, operators, pipeline),
		vault: vault && operator_only(db, operators, vault),
	});
}

function buildPulseForEnv(env: Bindings): ReturnType<typeof createPulse> | undefined {
	if (!env.PULSE_API_BASE || !env.PULSE_DEVPAD_INGEST_KEY || !env.DEVPAD_PROJECT_ID) return undefined;
	return createPulse({
		project_id: env.DEVPAD_PROJECT_ID,
		ingest_key: env.PULSE_DEVPAD_INGEST_KEY,
		endpoint: env.PULSE_API_BASE,
		release: env.GIT_SHA,
	});
}

/** v2.4 (task A3.3) — cron backstop re-enqueueing task_event rows a crashed waitUntil never drained. */
async function runHookStaleSweep(db: Database, env: Bindings): Promise<void> {
	if (!env.HOOKS_QUEUE) return;
	const result = await hooks.drain_stale_events(db, new CFQueueProvider(env.HOOKS_QUEUE));
	if (!result.ok) {
		console.error("[worker] hook stale-event sweep failed:", result.error);
		return;
	}
	if (result.value > 0) console.log(`[worker] re-enqueued ${String(result.value)} stale task_event row(s)`);
}

/** v2.4 (task A3.7) — retention sweep. `failed_permanent` hook_delivery rows are never touched (the visible DLQ). */
async function runHookRetentionSweep(db: Database): Promise<void> {
	const result = await hooks.sweep_retention(db);
	if (!result.ok) {
		console.error("[worker] hook retention sweep failed:", result.error);
		return;
	}
	const report = result.value;
	if (report.task_events_pruned > 0 || report.hook_deliveries_pruned > 0 || report.github_webhook_events_pruned > 0) {
		console.log("[worker] hook retention sweep pruned:", report);
	}
}

/** v2.4 graph sweep (task A2.4) — crash repair + invariant verification, on the existing 5-min cron. */
async function runGraphSweep(db: Database): Promise<void> {
	const result = await graph.sweep_graph(db);
	if (!result.ok) {
		console.error("[worker] graph sweep failed:", result.error);
		return;
	}
	const report = result.value;
	if (
		report.cascades_repaired > 0 ||
		report.rollups_repaired > 0 ||
		report.siblings_rebalanced > 0 ||
		report.cycle_violations > 0 ||
		report.depth_violations > 0
	) {
		console.log("[worker] graph sweep repaired/flagged:", report);
	}
}

/**
 * devpad-inbox (task 1.6, AD-9; hardened by task 6.3) — per-installation
 * reconcile + backfill, the org-admin claim re-check, and the unclaimed-
 * installation TTL purge, on the existing 5-min cron. A no-op when the App
 * isn't configured (AD-2). The provider is built per tick from the env
 * (secrets stay out of module scope — the module-scope token cache holds
 * only short-lived installation tokens); `rate_recorder` collects the
 * provider's `on_rate` notifications and the tick flushes them onto the
 * installation rows itself. A released claim emits ONE pulse
 * `github_claim_released` warning (installation id + reason, never a login).
 */
async function runGithubReconcile(db: Database, env: Bindings): Promise<void> {
	const github_app = github_app_setting(env);
	if ("kind" in github_app) return;

	const pulse = buildPulseForEnv(env);
	const sink = rate_recorder(db);
	const provider = http_github_app_provider({ credentials: github_app, on_rate: sink.on_rate });

	// AD-23 — unclaimed installations are inert bookkeeping, purged after
	// the 7-day TTL once per tick (best effort: a purge failure never
	// blocks the reconcile).
	const purge = await purge_unclaimed(db, new Date());
	if (!purge.ok) {
		console.error("[worker] github unclaimed-installation purge failed:", purge.error);
	} else if (purge.value.purged > 0) {
		console.log(`[worker] github purge removed ${String(purge.value.purged)} unclaimed installation(s)`);
	}

	const result = await reconcile_tick(db, provider, new Date(), sink, github_app.mirror_create_cap_per_repo_hour);
	if (!result.ok) {
		console.error("[worker] github reconcile tick failed:", result.error);
		return;
	}
	for (const released of result.value.claims_released) {
		pulse?.log("warn", "github_claim_released", {
			installation_id: released.installation_id,
			reason: released.reason,
		});
	}
	if (result.value.repos_reconciled > 0 || result.value.skipped_installations > 0) {
		console.log("[worker] github reconcile:", result.value);
	}
	if (pulse) await pulse.flush();
}

export function createUnifiedWorker(
	handlers: UnifiedHandlers,
	deps: { open_db?: OpenDb; session_introspector?: SessionIntrospector } = {},
) {
	const api = createApi();
	const open_db = deps.open_db ?? openD1;

	return {
		async fetch(inbound: Request, env: Bindings, ctx: ExecutionContext): Promise<Response> {
			const request = strip_internal_auth_headers(inbound);
			const hostname = hostnameFor(request);
			const path = new URL(request.url).pathname;

			const enriched_env = { ...env, internal_api: api };

			if (isApiRequest(path)) {
				return api.fetch(request, enriched_env, ctx);
			}

			// phase 3 (task 3.4a) — same resolution pattern as the API-side
			// middleware: injected introspector for the bun dev/test path,
			// `c.env.PIPELINES_SESSIONS` in the real runtime, and no Session
			// auth at all when the binding is unbound.
			const edge_introspector =
				deps.session_introspector ??
				(env.PIPELINES_SESSIONS ? rpc_session_introspector(env.PIPELINES_SESSIONS) : undefined);

			const auth = await resolveAuth(request, env, open_db, edge_introspector);

			const handler = hostname.startsWith("blog.")
				? handlers.blog
				: hostname.startsWith("media.")
					? handlers.media
					: handlers.devpad;

			let response: Response;
			try {
				response = await handler.fetch(auth.request, enriched_env, ctx);
			} catch (err) {
				console.error(`[worker] Astro handler threw for ${hostname}${path}:`, err);
				response = new Response("Not Found", { status: 404 });
			}

			if (auth.session_cookie) {
				const refreshed = new Response(response.body, response);
				refreshed.headers.append("Set-Cookie", auth.session_cookie);
				return refreshed;
			}

			return response;
		},

		async scheduled(event: ScheduledEvent, env: Bindings, ctx: ExecutionContext): Promise<void> {
			if (!env.DB) {
				return;
			}
			const db = createD1Database(env.DB);
			ctx.waitUntil(runGraphSweep(db));
			ctx.waitUntil(runHookStaleSweep(db, env));
			ctx.waitUntil(runHookRetentionSweep(db));
			ctx.waitUntil(runGithubReconcile(db, env));

			if (!env.MEDIA_CORPUS_BUCKET) {
				return;
			}
			const media_backend = create_cloudflare_backend({ d1: env.DB, r2: corpus_r2(env.MEDIA_CORPUS_BUCKET) });
			const app_ctx = createMediaContext({
				db,
				backend: media_backend,
				providerFactory: createProviderFactory(db),
				encryptionKey: env.ENCRYPTION_KEY,
				env: {
					REDDIT_CLIENT_ID: env.REDDIT_CLIENT_ID,
					REDDIT_CLIENT_SECRET: env.REDDIT_CLIENT_SECRET,
					TWITTER_CLIENT_ID: env.TWITTER_CLIENT_ID,
					TWITTER_CLIENT_SECRET: env.TWITTER_CLIENT_SECRET,
					GITHUB_CLIENT_ID: env.GITHUB_CLIENT_ID,
					GITHUB_CLIENT_SECRET: env.GITHUB_CLIENT_SECRET,
				},
			});
			ctx.waitUntil(handleCron(app_ctx));
		},

		/** v2.4 (task A3.3/A3.4) — `devpad-hooks`/`devpad-hooks-preview` consumer, real webhook/pipeline/vault executors. */
		async queue(batch: MessageBatch<{ event_id: string }>, env: Bindings, ctx: ExecutionContext): Promise<void> {
			if (!env.DB) return;
			const db = createD1Database(env.DB);
			const pulse = buildPulseForEnv(env);
			const executor = buildHookExecutor(env, db);

			for (const message of batch.messages) {
				const result = await process_task_event(db, { pulse, executor }, message.body.event_id);
				if (!result.ok) console.error("[worker] hook dispatch failed:", result.error);
				if (delivery_disposition(result) === "retry") {
					message.retry();
				} else {
					message.ack();
				}
			}

			if (pulse) ctx.waitUntil(pulse.flush());
		},
	};
}

export type { AstroHandler, UnifiedHandlers };
