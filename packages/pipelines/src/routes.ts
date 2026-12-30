/**
 * @module pipelines/routes
 *
 * Hono routes for the orchestrator Worker. Each route is a tiny
 * shape adapter:
 *
 * - parse the inbound request with Zod
 * - call into `@devpad/core/services/pipelines` for state-touching
 *   work, OR forward to the run's Durable Object via {@link DoRouter}
 * - serialize the Result into a `{ ok, value | error }` envelope
 *
 * The reads (`GET /runs/:id`) hit D1 directly — the DO state is
 * scheduling/scratch only.
 */

import type {
	EventDoRouter,
	EventPulseEmitter,
	EventWaitUntil,
	OidcSessionClaims,
	ResolvedPlan,
	RunTarget,
	VerifiedOidcClaims,
} from "@devpad/core/services/pipelines";
import {
	is_operator,
	is_operator_session,
	type Operators,
	require_operator_package,
	create_external_run,
	require_dispatch_grant,
	require_unarchived,
	set_package_archived,
	create_run,
	exchange_oidc_for_session,
	external_plan,
	get_run,
	ingest_event,
	is_terminal_status,
	list_runs,
	parse_external_target,
	resolve_run_plan,
	run_target_of,
} from "@devpad/core/services/pipelines";
import {
	create_analysis_template,
	delete_analysis_template,
	get_analysis_template,
	list_analysis_templates,
	update_analysis_template,
} from "@devpad/core/services/pipelines/analysis-templates";
import { approve_grant, deny_grant, list_grants, request_grant } from "@devpad/core/services/pipelines/grants";
import {
	create_trust_policy,
	delete_trust_policy,
	get_trust_policy,
	list_trust_policies,
	update_trust_policy,
} from "@devpad/core/services/pipelines/oidc-trust";
import {
	create_package,
	delete_package,
	get_package,
	list_packages,
	update_package,
} from "@devpad/core/services/pipelines/packages";
import type { PipelineTemplate } from "@devpad/pipeline-templates";
import { supersede_stale } from "@devpad/core/services/pipelines/supersede";
import {
	pipeline_dispatch,
	pipeline_package,
	pipeline_run,
	pipeline_stage_event,
	RUN_STATUSES,
	type RunStatus,
} from "@devpad/schema/database/schema";
import type { Database } from "@devpad/schema/database/types";
import type { PipelineRun, ServiceError } from "@devpad/schema";
import type { ExternalTarget } from "@devpad/schema/validation";
import { webhook_event_body } from "@devpad/schema/validation";
import type { Backend, Result, SnapshotMeta, VersionSetManifest } from "@f0rbit/corpus";
import { err, ok, try_catch, VersionSetManifestSchema, version_set_store } from "@f0rbit/corpus";
import { and, desc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import {
	deploy_mode as deploy_mode_zod,
	external_target as external_target_zod,
	pipeline_package_id,
} from "@devpad/schema/validation";
import {
	pipelines_supersede_stale_wire,
	wire_dispatch_entry,
	wire_grant,
	wire_package,
	wire_run,
	wire_stage_event,
	type PipelineDispatches,
	type PipelineIngestResponseWire,
} from "@devpad/schema/pipelines";
import type { AuthError, AuthIdentity } from "./auth";
import { apply_check_session } from "./check-session-route";
import type { CloudflareVaultBinding } from "./bindings";
import type { DoRouter } from "./do-router";
import { apply_ops_exceptions } from "./ops-exceptions-route";
import { validate_env } from "./env-schema";
import { is_record, read_json } from "./record";

export const create_run_body = z.object({
	package_id: z.string().min(1),
	/** Orchestred mode target. Mutually exclusive with `commit_sha`. */
	version_set_id: z.string().min(1).optional(),
	/** External mode target (#155): 40-hex SHA. Mutually exclusive with
	 * `version_set_id`. */
	commit_sha: z
		.string()
		.regex(/^[0-9a-f]{40}$/, "commit_sha must be a 40-hex SHA")
		.optional(),
});

type CreateRunBranch = { kind: "version_set"; version_set_id: string } | { kind: "commit"; commit_sha: string };

/**
 * Classify exactly-one-of version_set_id / commit_sha before any mode
 * checks. Both-set or neither-set is an invalid body, not a mode mismatch.
 */
const classify_create_run = (body: z.infer<typeof create_run_body>): Result<CreateRunBranch, "both" | "neither"> => {
	const { version_set_id, commit_sha } = body;
	if (version_set_id !== undefined) {
		return commit_sha !== undefined ? err("both") : ok({ kind: "version_set", version_set_id });
	}
	return commit_sha !== undefined ? ok({ kind: "commit", commit_sha }) : err("neither");
};

/**
 * Run-stage approval body. The approver NEVER comes from the body — it is
 * always the `X-Devpad-Actor` header forwarded by the devpad main Worker
 * after authenticating the human itself (see `require_human_actor`). An
 * unknown `user_id` field in the body is ignored: zod strips it, it is
 * never consulted.
 */
export const approve_body = z.object({
	stage_name: z.string().min(1),
	decision: z.enum(["approved", "denied"]),
	reason: z.string().optional(),
});

export const grant_approve_body = z.object({});

export const grant_deny_body = z.object({
	reason: z.string().optional(),
});

/**
 * `POST /grants` body (admin-only grant request, #155 onboarding).
 * `stage_name` is restricted to the two literals `CALLER_ENV` can ever
 * resolve to; `scope` mirrors the vault grant grammar — lowercase vendor
 * prefix followed by colon-separated segments (e.g.
 * `github:dispatch:owner/repo/deploy.yml`).
 */
export const create_grant_body = z.object({
	package_id: z.string().min(1),
	stage_name: z.enum(["staging", "production"]),
	scope: z
		.string()
		.max(200)
		.regex(/^[a-z0-9_-]+(:[A-Za-z0-9_./-]+)+$/, "scope must be colon-segmented, e.g. vendor:action[:detail]"),
});

export const create_package_body = z.object({
	id: pipeline_package_id,
	name: z.string().min(1).max(200),
	owner_id: z.string().min(1),
	repo_url: z.string().nullable().optional(),
	project_id: z.string().nullable().optional(),
	default_template_ref: z.string().nullable().optional(),
	deploy_mode: deploy_mode_zod.optional(),
	external_target: external_target_zod.nullable().optional(),
});

export const update_package_body = z.object({
	repo_url: z.string().nullable().optional(),
	project_id: z.string().nullable().optional(),
	default_template_ref: z.string().nullable().optional(),
	script_name_overrides: z.record(z.string(), z.string()).nullable().optional(),
	deploy_mode: deploy_mode_zod.optional(),
	external_target: external_target_zod.nullable().optional(),
});

/**
 * `POST /packages/:id/supersede-stale` body (pipeline-supersede plan).
 * `dry_run` runs the exact waiting-set predicate as a SELECT — the real
 * run is then guaranteed to supersede the same ids.
 */
export const supersede_stale_body = z.object({
	dry_run: z.boolean(),
});

export const oidc_exchange_body = z.object({
	jwt: z.string().min(1),
	package_id: z.string().min(1).optional(),
	requested_scope: z.array(z.string().min(1)).optional(),
});

const oidc_trust_repo_id = z.string().regex(/^\d+$/, "must be a numeric GitHub id").nullable().optional();

export const create_oidc_trust_body = z.object({
	owner_id: z.string().min(1),
	github_owner: z.string().min(1).max(200),
	provider: z.literal("github").optional(),
	repo_pattern: z.string().min(1).max(200).optional(),
	allowed_refs: z.array(z.string()).optional(),
	allowed_environments: z.array(z.string()).optional(),
	expected_audience: z.string().min(1),
	allowed_actions: z.array(z.string()).optional(),
	session_ttl_seconds: z.number().int().positive().optional(),
	repository_id: oidc_trust_repo_id,
	repository_owner_id: oidc_trust_repo_id,
});

export const update_oidc_trust_body = z.object({
	owner_id: z.string().min(1),
	github_owner: z.string().min(1).max(200).optional(),
	provider: z.literal("github").optional(),
	repo_pattern: z.string().min(1).max(200).optional(),
	allowed_refs: z.array(z.string()).optional(),
	allowed_environments: z.array(z.string()).optional(),
	expected_audience: z.string().min(1).optional(),
	allowed_actions: z.array(z.string()).optional(),
	session_ttl_seconds: z.number().int().positive().optional(),
	repository_id: oidc_trust_repo_id,
	repository_owner_id: oidc_trust_repo_id,
});

export const list_oidc_trust_query = z.object({
	owner_id: z.string().min(1),
});

export const list_analysis_templates_query = z.object({
	owner_id: z.string().min(1),
});

export const create_analysis_template_body = z.object({
	owner_id: z.string().min(1),
	name: z.string().min(1).max(200),
	threshold_dsl: z.string().min(1),
	query_dsl: z.unknown().optional(),
	window_ms: z.number().int().positive().optional(),
});

export const update_analysis_template_body = z.object({
	owner_id: z.string().min(1),
	name: z.string().min(1).max(200).optional(),
	threshold_dsl: z.string().min(1).optional(),
	query_dsl: z.unknown().optional(),
	window_ms: z.number().int().positive().optional(),
});

/**
 * Query-param parser for `GET /runs`. `limit` defaults to 50, capped at
 * 200. Unknown statuses fail with a typed error so the catalog UI can
 * surface the invalid value clearly.
 */
const LIST_RUNS_MAX_LIMIT = 200;
const LIST_RUNS_DEFAULT_LIMIT = 50;

const list_runs_query = z.object({
	package_id: z.string().min(1).optional(),
	status: z.enum(RUN_STATUSES).optional(),
	limit: z.coerce.number().int().positive().max(LIST_RUNS_MAX_LIMIT).optional(),
});

type ListRunsParsed = { package_id?: string; status?: RunStatus; limit: number };
type QueryParseError = { code: "invalid_query"; issues: unknown };

const parse_list_runs_query = (raw: Record<string, string>): Result<ListRunsParsed, QueryParseError> => {
	const parsed = list_runs_query.safeParse(raw);
	if (!parsed.success) return err({ code: "invalid_query", issues: parsed.error.issues });
	return ok({
		package_id: parsed.data.package_id,
		status: parsed.data.status,
		limit: parsed.data.limit ?? LIST_RUNS_DEFAULT_LIMIT,
	});
};

export type ManifestProvider = {
	get(version_set_id: string): Promise<VersionSetManifest | null>;
};

export type TemplateResolver = {
	resolve(package_id: string, version_set_id: string): Promise<PipelineTemplate | null>;
};

export type LineageProvider = {
	previous(package_id: string, version_set_id: string): Promise<string | null>;
};

export type AuthGate<T = void> = {
	check(request: Request): Promise<Result<T, AuthError>>;
};

export type PulseEmitterLite = {
	emit(event: { event: string } & Record<string, unknown>): Promise<unknown>;
};

/**
 * Dependency bundle for `POST /auth/github-oidc`. Pulled out so tests can
 * substitute in-memory verifier + signer (`@devpad/core` only describes
 * the contract; production wires through `jose` in `providers/`).
 */
export type OidcDeps = {
	verify_oidc: (jwt: string) => Promise<Result<VerifiedOidcClaims, { reason: string }>>;
	sign_session: (claims: OidcSessionClaims) => Promise<Result<string, { reason: string }>>;
	verify_session: (token: string) => Promise<Result<OidcSessionClaims, { reason: string }>>;
};

export type RoutesDeps = {
	db: Database;
	/** Devpad user ids allowed to use the orchestrator. Empty ⇒ nobody. */
	operators: Operators;
	do_router: DoRouter;
	manifests: ManifestProvider;
	templates: TemplateResolver;
	lineage: LineageProvider;
	// Optional: present when this Worker is wired to accept artifact
	// uploads. Old tests that only exercise `/runs` continue to pass a
	// minimal `RoutesDeps` without these.
	backend?: Backend;
	auth?: AuthGate<AuthIdentity>;
	pulse?: PulseEmitterLite;
	// Optional: present when the orchestrator is configured to mint OIDC
	// session tokens. Absent on minimal test setups; the route returns
	// 503 `auth_unavailable` in that case.
	oidc?: OidcDeps;
	// Optional: task 3.5 — `GET /ops/exceptions` deps. `vault` is vault's
	// `CloudflareVault` entrypoint (absent → 503 `vault_unbound`); `now`
	// is an injectable clock for the 24h `since` window (tests pin it;
	// production defaults to the real one).
	ops?: { vault?: CloudflareVaultBinding; now?: () => Date };
};

type AppCtx<Env extends object> = { Bindings: Env; Variables: { deps: RoutesDeps } };

/**
 * Public wire envelope. Errors land here as a single flat object —
 * `{ ok: false, error: { code, message, ...details } }`. Service
 * Results use `kind` (corpus convention) internally; the route
 * boundary normalises that to `code` via {@link to_wire_error}.
 *
 * Status code mapping is also done at the boundary — service errors
 * carry their own typed discriminator, but HTTP status is the route's
 * concern.
 */

type WireError = { code: string; message?: string } & Record<string, unknown>;

const STATUS_BY_CODE: Record<string, number> = {
	not_found: 404,
	validation: 400,
	validation_error: 400,
	bad_request: 400,
	conflict: 409,
	invalid_event: 409,
	terminal_state: 409,
	no_previous_version: 409,
	no_previous_version_set: 400,
	unauthorized: 401,
	forbidden: 403,
	auth_unavailable: 503,
	human_approval_required: 403,
	operator_required: 403,
	insufficient_scope: 403,
	package_scope_mismatch: 403,
	backend_unavailable: 503,
	storage_error: 500,
	store_error: 500,
	db_error: 500,
	network_error: 502,
	assets_upload_failed: 502,
	missing_gate: 500,
	// Phase 15 — OIDC exchange wire codes
	invalid_oidc_token: 401,
	trust_policy_failed: 403,
	package_not_found: 404,
	invalid_request: 400,
	// External deploy mode (#155)
	deploy_mode_mismatch: 400,
	no_previous_commit: 400,
};

const status_for_code = (code: string): number => STATUS_BY_CODE[code] ?? 500;

/**
 * Workers Logs breadcrumb for 5xx wire errors. SQLite/DB error messages
 * are safe (no secrets/tokens); operation + route + run_id are what an
 * operator needs — the bare `store_error` code alone was not enough to
 * root-cause the #155 approval FK failure.
 */
const log_5xx = (wire: WireError, status: number, context?: { run_id?: string; route?: string }): void => {
	if (status < 500) return;
	console.error(
		JSON.stringify({
			scope: "pipelines",
			status,
			route: context?.route,
			run_id: context?.run_id,
			error: { code: wire.code, operation: wire.operation, message: wire.message },
		}),
	);
};

/**
 * Swallowed-error guard (verification-hardening 2.3b): a promise fallback
 * (`p.catch(() => fallback)`) must never discard the rejection silently --
 * every use logs it before degrading to the fallback value.
 */
const caught_fallback = <T, F>(p: Promise<T>, fallback: F, context: string): Promise<T | F> =>
	p.catch((e: unknown) => {
		console.warn(`[pipelines] ${context}:`, e instanceof Error ? e.message : String(e));
		return fallback;
	});

/**
 * Normalise a service-layer error (`kind` discriminator, corpus convention)
 * into the public wire shape (`code` discriminator). Strips any outer
 * Result wrapping so a `{ ok, value | error }` envelope is never
 * double-wrapped when bubbled through the route layer.
 */
const to_wire_error = (input: unknown): WireError => {
	if (!is_record(input)) return { code: "unknown", message: String(input) };

	// Strip any accidental Result-envelope wrapping (input was already
	// `{ ok: false, error: ... }`). Always unwrap to the underlying error.
	if (input.ok === false && "error" in input) return to_wire_error(input.error);

	const code = typeof input.code === "string" ? input.code : typeof input.kind === "string" ? input.kind : "unknown";
	const { kind: _kind, code: _code, ok: _ok, ...rest } = input;
	return { code, ...rest };
};

const json_err_raw = (status: number, error: WireError): Response =>
	new Response(JSON.stringify({ ok: false, error }), {
		status,
		headers: { "content-type": "application/json" },
	});

/**
 * Emit a wire error from a service/Result error (or a literal
 * `WireError`). If `status` is omitted it's derived from the code.
 * The wire body carries the error's `operation` + `message` fields
 * verbatim (via the rest spread below) so UI/CLI callers see e.g.
 * "FOREIGN KEY constraint failed (write_decision)", not just `code`.
 */
const wire_err = (input: unknown, status?: number, context?: { run_id?: string; route?: string }): Response => {
	const wire = to_wire_error(input);
	const resolved = status ?? status_for_code(wire.code);
	log_5xx(wire, resolved, context);
	return json_err_raw(resolved, wire);
};

const json_ok = (value: unknown) =>
	new Response(JSON.stringify({ ok: true, value }), {
		status: 200,
		headers: { "content-type": "application/json" },
	});

// This package's tsconfig doesn't set `noUncheckedIndexedAccess`, so
// `rows[0]` types as the element directly — masking the real possibility of
// a zero-row query result. The declared return type here is honest about it.
const first_row = <T>(rows: T[]): T | undefined => rows[0];

/**
 * The request's `waitUntil`, when this Worker execution context has one.
 * Hono's `c.executionCtx` getter THROWS when the app was fetched without a
 * Cloudflare execution context (bun dev, integration tests driving
 * `app.fetch(req, env)` two-arg), so the absence probe goes through
 * `try_catch` — no try/catch statement, no empty catch (2.3b's selectors).
 * Absence means "no background lifetime available": the service awaits
 * its emit instead.
 */
const execution_wait_until = (c: {
	executionCtx: { waitUntil: (promise: Promise<unknown>) => void };
}): EventWaitUntil | undefined => {
	const ctx = try_catch(
		() => c.executionCtx,
		(cause) => String(cause),
	);
	if (!ctx.ok) return undefined;
	return (promise: Promise<unknown>) => {
		ctx.value.waitUntil(promise);
	};
};

/**
 * Build the `EventDeps` bundle the `ingest_event` service expects.
 * Wires the route layer's `do_router` (per-run stub) into the simpler
 * `(run_id, path, body) → Response` shape the service uses, promotes the
 * optional pulse emitter to a no-op when absent so the service can always
 * call it, and threads the request's `waitUntil` (when this Worker
 * execution context has one) so pulse emits survive past the response
 * instead of being cancelled by the runtime (#175).
 */
const make_event_deps = (
	deps: RoutesDeps,
	wait_until?: EventWaitUntil,
): { db: Database; pulse: EventPulseEmitter; do: EventDoRouter; wait_until?: EventWaitUntil } => {
	const pulse: EventPulseEmitter = deps.pulse ?? { emit: async () => undefined };
	const do_adapter: EventDoRouter = {
		fetch: async (run_id, path, body) => {
			const stub = deps.do_router.get(run_id);
			return stub.fetch(
				new Request(`https://run.local${path}`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(body),
				}),
			);
		},
	};
	return { db: deps.db, pulse, do: do_adapter, wait_until };
};

const do_call = async (deps: RoutesDeps, run_id: string, action: string, body: unknown): Promise<Response> => {
	const stub = deps.do_router.get(run_id);
	const req = new Request(`https://run.local/${action}`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	return stub.fetch(req);
};

export const make_routes = <Env extends object = object>(deps_factory: (env: Env) => RoutesDeps) => {
	const app = new Hono<AppCtx<Env>>();

	app.use("*", async (c, next) => {
		const deps = deps_factory(c.env);
		c.set("deps", deps);
		await next();
	});

	app.post("/runs", async (c) => {
		const body = await read_json(c.req);
		const parsed = create_run_body.safeParse(body);
		if (!parsed.success) return wire_err({ code: "invalid_body", issues: parsed.error.issues }, 400);
		const deps = c.get("deps");

		// Fail closed: every mutating route requires the auth gate. When
		// `deps.auth` is unset (token not bound / not wired), apply_auth
		// returns 503 `auth_unavailable` for admin-ish bearer flows too —
		// no identity can mint a run.
		const auth_result = await apply_auth(deps, c.req.raw);
		if (auth_result instanceof Response) return auth_result;
		const identity = auth_result.identity;

		const branch = classify_create_run(parsed.data);
		if (!branch.ok) {
			return wire_err(
				{
					code: "invalid_body",
					message:
						branch.error === "both"
							? "provide exactly one of version_set_id / commit_sha"
							: "provide version_set_id or commit_sha",
				},
				400,
			);
		}

		// Session identity must hold `runs:start` scope and the package
		// must be in their allowed list.
		const deny = session_scope_check(identity, "runs:start", parsed.data.package_id);
		if (deny !== null) return deny;

		const package_rows = await deps.db
			.select()
			.from(pipeline_package)
			.where(eq(pipeline_package.id, parsed.data.package_id));
		const package_row = first_row(package_rows);
		if (package_row === undefined)
			return wire_err({ code: "not_found", resource: "pipeline_package", id: parsed.data.package_id });

		const refused = await operator_package_check(deps, package_row.id);
		if (refused !== null) return refused;

		// Deploy-mode gating (#155): a commit body on an orchestrated
		// package — or a version-set body on an external package — is a
		// `deploy_mode_mismatch` (400), not a 404/409.
		if (branch.value.kind === "commit" && package_row.deploy_mode !== "external") {
			return wire_err({ code: "deploy_mode_mismatch", deploy_mode: package_row.deploy_mode, given: "commit_sha" }, 400);
		}
		if (branch.value.kind === "version_set" && package_row.deploy_mode === "external") {
			return wire_err(
				{ code: "deploy_mode_mismatch", deploy_mode: package_row.deploy_mode, given: "version_set_id" },
				400,
			);
		}

		if (branch.value.kind === "commit") {
			// External path: no manifest / template / version-set involved.
			// The gate + dispatch target come ONLY from the package row.
			const external_target = parse_external_target(package_row.external_target);
			if (!external_target.ok) return wire_err(external_target.error, 400);
			const created = await create_external_run(deps.db, {
				package_id: parsed.data.package_id,
				commit_sha: branch.value.commit_sha,
				external_target: external_target.value,
				kind: "deploy",
			});
			if (!created.ok) return wire_err(created.error, undefined, { route: "POST /runs" });

			const { run, plan } = created.value;
			const advance_res = await do_call(deps, run.id, "advance", { plan });
			let advance_body: unknown = null;
			try {
				const advance_json: unknown = await advance_res.json();
				advance_body = advance_json;
			} catch (error) {
				console.warn(
					"[pipelines] advance response body was not JSON:",
					error instanceof Error ? error.message : String(error),
				);
				advance_body = null;
			}
			if (advance_res.status >= 400)
				return wire_err(advance_body, advance_res.status, { run_id: run.id, route: "POST /runs" });
			return json_ok({ run_id: run.id, status: run.status, plan, advance: advance_body });
		}

		const version_set_id = branch.value.version_set_id;
		const manifest = await deps.manifests.get(version_set_id);
		// A version set may only be deployed by the package it was uploaded for.
		if (manifest === null || manifest.package !== package_row.id)
			return wire_err({ code: "not_found", resource: "version_set_manifest", id: version_set_id });

		const template = await deps.templates.resolve(parsed.data.package_id, version_set_id);
		if (template === null)
			return wire_err({ code: "not_found", resource: "pipeline_template", id: parsed.data.package_id });

		const previous_version_set_id = await deps.lineage.previous(parsed.data.package_id, version_set_id);

		const created = await create_run(deps.db, {
			package_id: parsed.data.package_id,
			template,
			manifest,
			version_set_id,
			previous_version_set_id,
		});
		if (!created.ok) return wire_err(created.error, undefined, { route: "POST /runs" });

		const { run, plan } = created.value;
		const advance_res = await do_call(deps, run.id, "advance", { plan });
		let advance_body: unknown = null;
		try {
			const advance_json: unknown = await advance_res.json();
			advance_body = advance_json;
		} catch (error) {
			console.warn(
				"[pipelines] advance response body was not JSON:",
				error instanceof Error ? error.message : String(error),
			);
			advance_body = null;
		}
		if (advance_res.status >= 400)
			return wire_err(advance_body, advance_res.status, { run_id: run.id, route: "POST /runs" });

		return json_ok({ run_id: run.id, status: run.status, plan, advance: advance_body });
	});

	// Reads require the admin bearer, or a CI session limited to the
	// packages it was minted for. Auth runs before any lookup.

	app.get("/runs", async (c) => {
		const deps = c.get("deps");
		const auth_result = await apply_auth(deps, c.req.raw);
		if (auth_result instanceof Response) return auth_result;
		const identity = auth_result.identity;

		const filter = parse_list_runs_query(c.req.query());
		if (!filter.ok) return wire_err(filter.error, 400);

		const { package_id } = filter.value;
		const deny = package_id === undefined ? null : session_package_check(identity, package_id);
		if (deny !== null) return deny;

		// Narrowed in the query, so `limit` counts only visible rows.
		const result = await list_runs(deps.db, {
			...filter.value,
			...(identity.kind === "session" ? { package_ids: identity.package_ids } : {}),
		});
		if (!result.ok) return wire_err(result.error);
		return json_ok(result.value.map(wire_run));
	});

	app.get("/runs/:id", async (c) => {
		const deps = c.get("deps");
		const auth_result = await apply_auth(deps, c.req.raw);
		if (auth_result instanceof Response) return auth_result;

		const run = await get_run(deps.db, c.req.param("id"));
		if (!run.ok) return wire_err(run.error);
		const deny = session_package_check(auth_result.identity, run.value.package_id);
		if (deny !== null) return deny;
		return json_ok(wire_run(run.value));
	});

	// ─── Phase 2.C — webhook event ingestion ────────────────────────
	//
	// `POST /runs/:id/events`
	//   Idempotently record an external webhook event against an in-flight
	//   run. Admin bearer bypasses scope checks; session JWT must carry
	//   `runs:events` scope AND the run's `package_id` must be in the
	//   session's allowed `package_ids`. Body parsed via
	//   `webhook_event_body` Zod schema from `@devpad/schema/validation`;
	//   `idempotency_key` may also be supplied via header
	//   `X-Idempotency-Key` (header takes precedence). The value carries a
	//   `tick` field (#155): the AWAITED outcome of the DO
	//   `/external-event` call (`applied` / `noop:<reason>` /
	//   `failed:<message>` / `skipped:*`) so CI logs can tell whether the
	//   run actually advanced.
	//
	// `GET /runs/:id/events`
	//   Read-only listing of stored events for a run, newest-first. Same
	//   auth as `GET /runs/:id`: if you can read the run you can read its
	//   events.

	app.post("/runs/:id/events", async (c) => {
		const deps = c.get("deps");
		const run_id = c.req.param("id");

		const auth_result = await apply_auth(deps, c.req.raw);
		if (auth_result instanceof Response) return auth_result;
		const identity = auth_result.identity;

		const body = await read_json(c.req);
		const parsed = webhook_event_body.safeParse(body);
		if (!parsed.success) return wire_err({ code: "invalid_body", issues: parsed.error.issues }, 400);

		// Load the run early — we need its `package_id` for the session
		// scope check + for the service-layer caller check.
		const run = await get_run(deps.db, run_id);
		if (!run.ok) return wire_err(run.error);

		const refused = await operator_package_check(deps, run.value.package_id);
		if (refused !== null) return refused;

		if (identity.kind === "session") {
			if (!identity.scope.includes("runs:events")) {
				return wire_err({ code: "insufficient_scope", required: "runs:events", granted: identity.scope }, 403);
			}
			if (!identity.package_ids.includes(run.value.package_id)) {
				return wire_err(
					{
						code: "package_scope_mismatch",
						package_id: run.value.package_id,
						allowed_package_ids: identity.package_ids,
					},
					403,
				);
			}
		}

		// Header `X-Idempotency-Key` takes precedence over the body field.
		const header_key = c.req.header("x-idempotency-key");
		const idempotency_key = header_key !== undefined && header_key !== "" ? header_key : parsed.data.idempotency_key;

		const event_deps = make_event_deps(deps, execution_wait_until(c));
		const result = await ingest_event(event_deps, {
			run_id,
			package_id: run.value.package_id,
			stage_name: parsed.data.stage_name,
			kind: parsed.data.kind,
			payload: parsed.data.payload,
			idempotency_key,
		});
		if (!result.ok) return wire_err(result.error);

		const status = result.value.duplicated ? 200 : 201;
		const value = result.value satisfies PipelineIngestResponseWire;
		return new Response(JSON.stringify({ ok: true, value }), {
			status,
			headers: { "content-type": "application/json" },
		});
	});

	app.get("/runs/:id/events", async (c) => {
		const deps = c.get("deps");
		const run_id = c.req.param("id");

		const auth_result = await apply_auth(deps, c.req.raw);
		if (auth_result instanceof Response) return auth_result;

		// Confirm the run exists so `404` propagates correctly regardless
		// of whether the events table is empty.
		const run = await get_run(deps.db, run_id);
		if (!run.ok) return wire_err(run.error);
		const deny = session_package_check(auth_result.identity, run.value.package_id);
		if (deny !== null) return deny;

		try {
			const rows = await deps.db
				.select()
				.from(pipeline_stage_event)
				.where(eq(pipeline_stage_event.run_id, run_id))
				.orderBy(desc(pipeline_stage_event.ts));
			return json_ok(rows.map(wire_stage_event));
		} catch (e) {
			return wire_err({ code: "db_error", message: `failed to list pipeline_stage_event: ${String(e)}` }, 500);
		}
	});

	// ─── External deploy mode (#155) — dispatch verification ────────
	//
	// `GET /runs/:id/dispatches` — the guard CI's production job runs
	// FIRST: it proves (a) the run was created through the orchestrator
	// for exactly this commit, (b) a `pipeline_dispatch` row for the
	// stage exists with status `dispatched` (i.e. a devpad-approved
	// dispatch actually happened), and (c) the run is still in an
	// in-flight deploy state. The CLI's `runs verify-dispatch` turns
	// this into an exit code so a manual `workflow_dispatch` from
	// GitHub without a devpad approval cannot deploy.
	//
	// Auth REQUIRED: admin bearer passes; session identities must carry
	// `runs:events` scope AND have the run's package in `package_ids`
	// (CI holds this — same policy as `POST /runs/:id/events`).
	app.get("/runs/:id/dispatches", async (c) => {
		const deps = c.get("deps");
		const run_id = c.req.param("id");

		const auth_result = await apply_auth(deps, c.req.raw);
		if (auth_result instanceof Response) return auth_result;

		const run = await get_run(deps.db, run_id);
		if (!run.ok) return wire_err(run.error);

		const deny = session_scope_check(auth_result.identity, "runs:events", run.value.package_id);
		if (deny !== null) return deny;

		try {
			const rows = await deps.db.select().from(pipeline_dispatch).where(eq(pipeline_dispatch.run_id, run_id));
			const ledger = {
				run_id: run.value.id,
				run_status: run.value.status,
				commit_sha: run.value.commit_sha,
				dispatches: rows.map(wire_dispatch_entry),
			} satisfies PipelineDispatches;
			return json_ok(ledger);
		} catch (e) {
			return wire_err({ code: "db_error", message: `failed to list pipeline_dispatch: ${String(e)}` }, 500);
		}
	});

	app.post("/runs/:id/approve", async (c) => {
		const deps = c.get("deps");
		const run_id = c.req.param("id");

		// Manual-gate decisions are HUMAN ONLY: admin identity forwarding a
		// `X-Devpad-Actor` user with channel `user`. The actor recorded on
		// the approval is the header value; any `user_id` in the body is
		// ignored (stripped by `approve_body`).
		const human = await require_human_actor(deps, c.req.raw);
		if (human instanceof Response) return human;

		const body = await read_json(c.req);
		const parsed = approve_body.safeParse(body);
		if (!parsed.success) return wire_err({ code: "invalid_body", issues: parsed.error.issues }, 400);

		// We need the plan for the DO call — read it from D1 (resolved_rollout + resolved_gates).
		const run = await get_run(deps.db, run_id);
		if (!run.ok) return wire_err(run.error);

		const refused = await operator_package_check(deps, run.value.package_id);
		if (refused !== null) return refused;

		// Reconstruct the plan. External runs (commit target) derive the
		// fixed plan from the package row; orchestrated runs re-resolve
		// from template + manifest.
		const plan = await reconstruct_plan_for_run(deps, run.value);
		if (plan === null) return wire_err({ code: "plan_unavailable", run_id });

		const response = await do_call(deps, run_id, "approve", {
			stage_name: parsed.data.stage_name,
			decision: parsed.data.decision,
			reason: parsed.data.reason,
			actor: human.actor,
			plan,
		});
		return normalise_do_response(response, { run_id, route: "POST /runs/:id/approve" });
	});

	// ─── External deploy mode (#155) — redispatch ─────────────────────
	//
	// `POST /runs/:id/redispatch` — human-only: re-dispatches a FAILED
	// `pipeline_dispatch` row via a guarded `WHERE status = 'failed'`
	// update. A run that never claimed a dispatch (or one whose dispatch
	// is `claimed`/`dispatched`) is rejected with a conflict.

	app.post("/runs/:id/redispatch", async (c) => {
		const deps = c.get("deps");
		const run_id = c.req.param("id");

		const human = await require_human_actor(deps, c.req.raw);
		if (human instanceof Response) return human;

		const run = await get_run(deps.db, run_id);
		if (!run.ok) return wire_err(run.error);

		const refused = await operator_package_check(deps, run.value.package_id);
		if (refused !== null) return refused;

		const response = await do_call(deps, run_id, "redispatch", { actor: human.actor });
		return normalise_do_response(response, { run_id, route: "POST /runs/:id/redispatch" });
	});

	app.post("/runs/:id/cancel", async (c) => {
		const deps = c.get("deps");
		const run_id = c.req.param("id");

		// Cancel is machine-operable: admin identity is unscoped; a session
		// identity (CI) must hold `runs:cancel` for the run's package.
		const auth_result = await apply_auth(deps, c.req.raw);
		if (auth_result instanceof Response) return auth_result;

		const run = await get_run(deps.db, run_id);
		if (!run.ok) return wire_err(run.error);

		const deny = session_scope_check(auth_result.identity, "runs:cancel", run.value.package_id);
		if (deny !== null) return deny;
		const refused = await operator_package_check(deps, run.value.package_id);
		if (refused !== null) return refused;

		const plan = await reconstruct_plan_for_run(deps, run.value);
		if (plan === null) return wire_err({ code: "plan_unavailable", run_id });
		const response = await do_call(deps, run_id, "cancel", { plan });
		return normalise_do_response(response, { run_id, route: "POST /runs/:id/cancel" });
	});

	app.post("/runs/:id/rollback", async (c) => {
		const deps = c.get("deps");
		const run_id = c.req.param("id");

		// Authenticate before touching the run: an unauthenticated caller
		// must get the fail-closed 401/503, never a run-existence 404.
		const auth_result = await apply_auth(deps, c.req.raw);
		if (auth_result instanceof Response) return auth_result;

		const source_run = await get_run(deps.db, run_id);
		if (!source_run.ok) return wire_err(source_run.error);
		const source = source_run.value;
		const refused = await operator_package_check(deps, source.package_id);
		if (refused !== null) return refused;
		const source_target = run_target_of(source);

		// External rollback (#155) is HUMAN ONLY — CI identities can never
		// move production backwards on an externally-deployed package. The
		// rollback run dispatches production directly with the previous
		// complete run's SHA through the same claim path.
		if (source_target?.kind === "commit") {
			const human = await require_human_actor(deps, c.req.raw);
			if (human instanceof Response) return human;
			return apply_external_rollback(deps, source, human.actor);
		}

		// Malformed run rows (neither/both of version_set_id + commit_sha
		// set) can't reconstruct a plan — refuse rather than straddle.
		if (source_target === null) {
			return wire_err({ code: "plan_unavailable", run_id }, 500);
		}

		// Rollback is machine-operable: admin identity is unscoped; a
		// session identity (CI) must hold `runs:rollback` for the run's package.
		const deny = session_scope_check(auth_result.identity, "runs:rollback", source.package_id);
		if (deny !== null) return deny;

		// Resolve the predecessor in lineage. If there is none, this run
		// has nothing to roll back to and we refuse — the operator should
		// re-upload a known-good version-set instead.
		const previous_version_set_id = await deps.lineage.previous(source.package_id, source_target.version_set_id);
		if (previous_version_set_id === null) {
			return wire_err({ code: "no_previous_version_set", run_id, version_set_id: source_target.version_set_id }, 400);
		}

		const live = await require_unarchived(deps.db, source.package_id);
		if (!live.ok) return wire_err(live.error);

		// In-flight source runs get cancelled first so we don't have two
		// runs trying to mutate the same script. Terminal-state sources are
		// left alone — the new rollback run carries the audit trail.
		if (!is_terminal_status(source.status)) {
			const source_plan = await reconstruct_plan_for_run(deps, source);
			if (source_plan !== null) {
				await caught_fallback(
					do_call(deps, run_id, "cancel", { plan: source_plan }),
					null,
					"best-effort source cancel failed",
				);
			}
		}

		// Build the rollback run targeting the predecessor at 100%.
		const manifest = await deps.manifests.get(previous_version_set_id);
		if (manifest === null)
			return wire_err({ code: "not_found", resource: "version_set_manifest", id: previous_version_set_id });
		const template = await deps.templates.resolve(source.package_id, previous_version_set_id);
		if (template === null) return wire_err({ code: "not_found", resource: "pipeline_template", id: source.package_id });
		const predecessor_of_predecessor = await deps.lineage.previous(source.package_id, previous_version_set_id);

		const created = await create_run(deps.db, {
			package_id: source.package_id,
			template,
			manifest,
			version_set_id: previous_version_set_id,
			previous_version_set_id: predecessor_of_predecessor,
			kind: "rollback",
		});
		if (!created.ok) return wire_err(created.error);

		return finish_rollback_response(
			deps,
			created.value,
			{ kind: "version_set", version_set_id: previous_version_set_id },
			run_id,
		);
	});

	app.get("/grants", async (c) => {
		const deps = c.get("deps");
		const auth_result = await apply_auth(deps, c.req.raw);
		if (auth_result instanceof Response) return auth_result;

		const package_id = c.req.query("package_id");
		if (!package_id) return wire_err({ code: "missing_param", param: "package_id" }, 400);
		const deny = session_package_check(auth_result.identity, package_id);
		if (deny !== null) return deny;

		const grants_result = await list_grants(deps.db, package_id);
		if (!grants_result.ok) return wire_err(grants_result.error);
		return json_ok(grants_result.value.map(wire_grant));
	});

	// ─── POST /grants (admin-only grant request) ─────────────────────
	//
	// #155 onboarding: registering a NEW (package, stage, scope) grant
	// starts as a PENDING row that a human approves in the devpad web UI
	// via `POST /grants/:id/approve` (human-only, see below). Like
	// `/oidc-trust`, this route requires the admin identity (literal
	// `PIPELINES_TOKEN`) — a session JWT must never be able to mint
	// itself broader vault access, and the devpad main-Worker proxy
	// deliberately does NOT forward it (admin/ops surface only).
	app.post("/grants", async (c) => {
		const deps = c.get("deps");
		const auth_result = await apply_auth(deps, c.req.raw);
		if (auth_result instanceof Response) return auth_result;
		if (auth_result.identity.kind !== "admin")
			return wire_err({ code: "forbidden", message: "grant requests require admin auth" }, 403);

		const body = await read_json(c.req);
		const parsed = create_grant_body.safeParse(body);
		if (!parsed.success) return wire_err({ code: "invalid_body", issues: parsed.error.issues }, 400);
		const { package_id, stage_name, scope } = parsed.data;

		const package_rows = await deps.db.select().from(pipeline_package).where(eq(pipeline_package.id, package_id));
		if (first_row(package_rows) === undefined)
			return wire_err({ code: "not_found", resource: "pipeline_package", id: package_id });

		// Idempotent: an existing grant for the same (package, stage,
		// scope) is returned as-is (200) instead of inserting a duplicate
		// row — `pipeline_grant` has no unique key on that triple, so the
		// check is code-level.
		const existing = await list_grants(deps.db, package_id);
		if (!existing.ok) return wire_err(existing.error);
		const duplicate = existing.value.find((g) => g.stage_name === stage_name && g.scope === scope);
		if (duplicate !== undefined) return json_ok(wire_grant(duplicate));

		const created = await request_grant(deps.db, package_id, stage_name, scope);
		if (!created.ok) return wire_err(created.error);
		return new Response(JSON.stringify({ ok: true, value: wire_grant(created.value) }), {
			status: 201,
			headers: { "content-type": "application/json" },
		});
	});

	app.post("/grants/:id/approve", async (c) => {
		const deps = c.get("deps");

		// Grant decisions are HUMAN ONLY — same actor-header contract as
		// run approvals (see `require_human_actor`).
		const human = await require_human_actor(deps, c.req.raw);
		if (human instanceof Response) return human;

		const body = await read_json(c.req);
		const parsed = grant_approve_body.safeParse(body ?? {});
		if (!parsed.success) return wire_err({ code: "invalid_body", issues: parsed.error.issues }, 400);

		const grant_id = c.req.param("id");
		const result = await approve_grant(deps.db, grant_id, human.actor);
		if (!result.ok) return wire_err(result.error);
		return json_ok(wire_grant(result.value));
	});

	app.post("/grants/:id/deny", async (c) => {
		const deps = c.get("deps");

		// Grant decisions are HUMAN ONLY — same actor-header contract as
		// run approvals (see `require_human_actor`).
		const human = await require_human_actor(deps, c.req.raw);
		if (human instanceof Response) return human;

		const body = await read_json(c.req);
		const parsed = grant_deny_body.safeParse(body ?? {});
		if (!parsed.success) return wire_err({ code: "invalid_body", issues: parsed.error.issues }, 400);

		const grant_id = c.req.param("id");
		const result = await deny_grant(deps.db, grant_id, human.actor, parsed.data.reason);
		if (!result.ok) return wire_err(result.error);
		return json_ok({ success: true });
	});

	app.get("/packages", async (c) => {
		const deps = c.get("deps");
		const auth_result = await apply_auth(deps, c.req.raw);
		if (auth_result instanceof Response) return auth_result;
		const identity = auth_result.identity;

		const project_id = c.req.query("project_id");
		const result = await list_packages(deps.db, {
			include_archived: c.req.query("include_archived") === "true",
			...(project_id !== undefined ? { project_id } : {}),
		});
		if (!result.ok) return wire_err(result.error);
		const visible = result.value.filter((pkg) => session_package_check(identity, pkg.id) === null);
		return json_ok(visible.map(wire_package));
	});

	app.get("/packages/:id", async (c) => {
		const deps = c.get("deps");
		const auth_result = await apply_auth(deps, c.req.raw);
		if (auth_result instanceof Response) return auth_result;
		const deny = session_package_check(auth_result.identity, c.req.param("id"));
		if (deny !== null) return deny;

		const result = await get_package(deps.db, c.req.param("id"));
		if (!result.ok) return wire_err(result.error);
		return json_ok(wire_package(result.value));
	});

	// ─── Package write routes (auth-gated) ──────────────────────────
	//
	// POST/PATCH/DELETE `/packages` go through the same bearer-token
	// gate as `/artifacts/*` so the CLI can register / update / remove
	// packages without ever touching D1 directly.

	app.post("/packages", async (c) => {
		const deps = c.get("deps");
		const auth_result = await apply_auth(deps, c.req.raw);
		if (auth_result instanceof Response) return auth_result;

		const body = await read_json(c.req);
		const parsed = create_package_body.safeParse(body);
		if (!parsed.success) return wire_err({ code: "invalid_body", issues: parsed.error.issues }, 400);

		const deny = session_scope_check(auth_result.identity, "packages:write", null);
		if (deny !== null) return deny;

		const result = await create_package(deps.db, parsed.data);
		if (!result.ok) return wire_err(result.error);
		return json_ok(wire_package(result.value));
	});

	app.patch("/packages/:id", async (c) => {
		const deps = c.get("deps");
		const auth_result = await apply_auth(deps, c.req.raw);
		if (auth_result instanceof Response) return auth_result;

		const body = await read_json(c.req);
		const parsed = update_package_body.safeParse(body);
		if (!parsed.success) return wire_err({ code: "invalid_body", issues: parsed.error.issues }, 400);

		const deny = session_scope_check(auth_result.identity, "packages:write", c.req.param("id"));
		if (deny !== null) return deny;
		if (auth_result.identity.kind !== "admin" && parsed.data.script_name_overrides !== undefined)
			return wire_err({ code: "operator_required", message: "script name overrides are set by an operator" });

		const result = await update_package(deps.db, c.req.param("id"), parsed.data);
		if (!result.ok) return wire_err(result.error);
		return json_ok(wire_package(result.value));
	});

	app.delete("/packages/:id", async (c) => {
		const deps = c.get("deps");
		const auth_result = await apply_auth(deps, c.req.raw);
		if (auth_result instanceof Response) return auth_result;

		const deny = session_scope_check(auth_result.identity, "packages:write", c.req.param("id"));
		if (deny !== null) return deny;

		const result = await delete_package(deps.db, c.req.param("id"));
		if (!result.ok) return wire_err(result.error);
		return json_ok({ deleted: true });
	});

	// Archive keeps history and hides the package; auth matches DELETE.
	for (const action of ["archive", "unarchive"] as const) {
		app.post(`/packages/:id/${action}`, async (c) => {
			const deps = c.get("deps");
			const auth_result = await apply_auth(deps, c.req.raw);
			if (auth_result instanceof Response) return auth_result;

			const package_id = c.req.param("id");
			const deny = session_scope_check(auth_result.identity, "packages:write", package_id);
			if (deny !== null) return deny;

			const result = await set_package_archived(deps.db, package_id, action === "archive", new Date().toISOString());
			if (!result.ok) return wire_err(result.error);
			return json_ok(wire_package(result.value));
		});
	}

	// ─── POST /packages/:id/supersede-stale (admin-only ops verb) ────
	//
	// Collapses every older `awaiting_approval` deploy run of the package
	// waiting at a given stage into `superseded` (pipeline-supersede
	// plan). The arrival hook already does this convergently on every
	// transition into `awaiting_approval`; this route exists for the
	// legacy waiting piles no arrival will ever touch. `dry_run: true`
	// answers the exact set the real run would supersede.
	//
	// Auth mirrors `POST /grants` / `/oidc-trust`: admin identity only —
	// a session JWT can never mint itself this power, unauthenticated
	// callers 401, an unset gate 503 fail-closed. NOT forwarded by the
	// main-Worker proxy (admin/ops surface).
	app.post("/packages/:id/supersede-stale", async (c) => {
		const deps = c.get("deps");
		const auth_result = await apply_auth(deps, c.req.raw);
		if (auth_result instanceof Response) return auth_result;
		if (auth_result.identity.kind !== "admin")
			return wire_err({ code: "forbidden", message: "supersede-stale requires admin auth" }, 403);

		const body = await read_json(c.req);
		const parsed = supersede_stale_body.safeParse(body);
		if (!parsed.success) return wire_err({ code: "invalid_body", issues: parsed.error.issues }, 400);

		const package_id = c.req.param("id");
		const package_rows = await deps.db.select().from(pipeline_package).where(eq(pipeline_package.id, package_id));
		if (first_row(package_rows) === undefined)
			return wire_err({ code: "not_found", resource: "pipeline_package", id: package_id });

		const result = await supersede_stale(deps.db, {
			package_id,
			dry_run: parsed.data.dry_run,
			now: new Date().toISOString(),
		});
		if (!result.ok) return wire_err(result.error, undefined, { route: "POST /packages/:id/supersede-stale" });

		const value = pipelines_supersede_stale_wire.parse({
			dry_run: parsed.data.dry_run,
			superseded: result.value.superseded,
		});
		return json_ok(value);
	});

	// ─── OIDC exchange route ────────────────────────────────────────
	//
	// `POST /auth/github-oidc` — accepts a GitHub Actions OIDC JWT,
	// verifies it against the GitHub JWKS, matches against a
	// `pipeline_oidc_trust` policy, and mints an orchestrator-signed
	// session JWT scoped to a specific `package_id`.
	//
	// Intentionally UNAUTHENTICATED at the bearer layer — the OIDC JWT
	// in the body IS the auth. See plan §E.2.

	app.post("/auth/github-oidc", async (c) => apply_oidc_exchange(c.req.raw, c.get("deps")));

	// Local operator path (verification-hardening 3.3): admin-only route
	// minting a read-only `check:read` session for local `check` runs.
	// Handler lives in `check-session-route.ts`.
	app.post("/auth/check-session", async (c) => apply_check_session(c.req.raw, c.get("deps")));

	// Ops surface (verification-hardening 3.5): Workers exceptions since
	// deploy, queried through vault's `CloudflareVault` entrypoint.
	// Admin bearer or a `check:read` session; the vault identity is
	// derived from the verified caller. Handler lives in
	// `ops-exceptions-route.ts`.
	app.get("/ops/exceptions", (c) => apply_ops_exceptions(c.req.raw, c.get("deps")));

	// ─── OIDC trust-policy routes (admin-only) ──────────────────────
	//
	// Managing trust policies via a session token would be circular —
	// a holder of a session could mint themselves broader scopes. These
	// routes require admin identity (literal `PIPELINES_TOKEN`); session
	// JWTs are explicitly rejected even when they pass `apply_auth`.

	app.get("/oidc-trust", async (c) => {
		const deps = c.get("deps");
		const auth_result = await apply_auth(deps, c.req.raw);
		if (auth_result instanceof Response) return auth_result;
		if (auth_result.identity.kind !== "admin")
			return wire_err({ code: "forbidden", message: "trust policy management requires admin auth" }, 403);

		const parsed = list_oidc_trust_query.safeParse(c.req.query());
		if (!parsed.success) return wire_err({ code: "invalid_query", issues: parsed.error.issues }, 400);

		const result = await list_trust_policies(deps.db, { owner_id: parsed.data.owner_id });
		if (!result.ok) return wire_err(result.error);
		return json_ok(result.value);
	});

	app.get("/oidc-trust/:id", async (c) => {
		const deps = c.get("deps");
		const auth_result = await apply_auth(deps, c.req.raw);
		if (auth_result instanceof Response) return auth_result;
		if (auth_result.identity.kind !== "admin")
			return wire_err({ code: "forbidden", message: "trust policy management requires admin auth" }, 403);

		const parsed = list_oidc_trust_query.safeParse(c.req.query());
		if (!parsed.success) return wire_err({ code: "invalid_query", issues: parsed.error.issues }, 400);

		const result = await get_trust_policy(deps.db, { id: c.req.param("id"), owner_id: parsed.data.owner_id });
		if (!result.ok) return wire_err(result.error);
		return json_ok(result.value);
	});

	app.post("/oidc-trust", async (c) => {
		const deps = c.get("deps");
		const auth_result = await apply_auth(deps, c.req.raw);
		if (auth_result instanceof Response) return auth_result;
		if (auth_result.identity.kind !== "admin")
			return wire_err({ code: "forbidden", message: "trust policy management requires admin auth" }, 403);

		const body = await read_json(c.req);
		const parsed = create_oidc_trust_body.safeParse(body);
		if (!parsed.success) return wire_err({ code: "invalid_body", issues: parsed.error.issues }, 400);

		const result = await create_trust_policy(deps.db, parsed.data);
		if (!result.ok) return wire_err(result.error);
		return json_ok(result.value);
	});

	app.patch("/oidc-trust/:id", async (c) => {
		const deps = c.get("deps");
		const auth_result = await apply_auth(deps, c.req.raw);
		if (auth_result instanceof Response) return auth_result;
		if (auth_result.identity.kind !== "admin")
			return wire_err({ code: "forbidden", message: "trust policy management requires admin auth" }, 403);

		const body = await read_json(c.req);
		const parsed = update_oidc_trust_body.safeParse(body);
		if (!parsed.success) return wire_err({ code: "invalid_body", issues: parsed.error.issues }, 400);

		const { owner_id, ...patch } = parsed.data;
		const result = await update_trust_policy(deps.db, { id: c.req.param("id"), owner_id, ...patch });
		if (!result.ok) return wire_err(result.error);
		return json_ok(result.value);
	});

	app.delete("/oidc-trust/:id", async (c) => {
		const deps = c.get("deps");
		const auth_result = await apply_auth(deps, c.req.raw);
		if (auth_result instanceof Response) return auth_result;
		if (auth_result.identity.kind !== "admin")
			return wire_err({ code: "forbidden", message: "trust policy management requires admin auth" }, 403);

		const parsed = list_oidc_trust_query.safeParse(c.req.query());
		if (!parsed.success) return wire_err({ code: "invalid_query", issues: parsed.error.issues }, 400);

		const result = await delete_trust_policy(deps.db, { id: c.req.param("id"), owner_id: parsed.data.owner_id });
		if (!result.ok) return wire_err(result.error);
		return json_ok({ deleted: true });
	});

	// ─── Analysis template routes ───────────────────────────────────
	//
	// Manage `pipeline_analysis_template` rows — the threshold DSL +
	// window referenced by `analysis` gates. Writes require admin
	// identity (mirrors `/oidc-trust`); reads also require admin since
	// templates are owner-scoped. `owner_id` is a required query param /
	// body field on every operation. Service-layer `validation_error`
	// (e.g. malformed threshold DSL) surfaces as 400.

	app.get("/analysis-templates", async (c) => {
		const deps = c.get("deps");
		const auth_result = await apply_auth(deps, c.req.raw);
		if (auth_result instanceof Response) return auth_result;
		if (auth_result.identity.kind !== "admin")
			return wire_err({ code: "forbidden", message: "analysis template management requires admin auth" }, 403);

		const parsed = list_analysis_templates_query.safeParse(c.req.query());
		if (!parsed.success) return wire_err({ code: "invalid_query", issues: parsed.error.issues }, 400);

		const result = await list_analysis_templates(deps.db, { owner_id: parsed.data.owner_id });
		if (!result.ok) return wire_err(result.error);
		return json_ok(result.value);
	});

	app.get("/analysis-templates/:id", async (c) => {
		const deps = c.get("deps");
		const auth_result = await apply_auth(deps, c.req.raw);
		if (auth_result instanceof Response) return auth_result;
		if (auth_result.identity.kind !== "admin")
			return wire_err({ code: "forbidden", message: "analysis template management requires admin auth" }, 403);

		const parsed = list_analysis_templates_query.safeParse(c.req.query());
		if (!parsed.success) return wire_err({ code: "invalid_query", issues: parsed.error.issues }, 400);

		const result = await get_analysis_template(deps.db, { id: c.req.param("id"), owner_id: parsed.data.owner_id });
		if (!result.ok) return wire_err(result.error);
		return json_ok(result.value);
	});

	app.post("/analysis-templates", async (c) => {
		const deps = c.get("deps");
		const auth_result = await apply_auth(deps, c.req.raw);
		if (auth_result instanceof Response) return auth_result;
		if (auth_result.identity.kind !== "admin")
			return wire_err({ code: "forbidden", message: "analysis template management requires admin auth" }, 403);

		const body = await read_json(c.req);
		const parsed = create_analysis_template_body.safeParse(body);
		if (!parsed.success) return wire_err({ code: "invalid_body", issues: parsed.error.issues }, 400);

		const result = await create_analysis_template(deps.db, parsed.data);
		if (!result.ok) return wire_err(result.error);
		return json_ok(result.value);
	});

	app.patch("/analysis-templates/:id", async (c) => {
		const deps = c.get("deps");
		const auth_result = await apply_auth(deps, c.req.raw);
		if (auth_result instanceof Response) return auth_result;
		if (auth_result.identity.kind !== "admin")
			return wire_err({ code: "forbidden", message: "analysis template management requires admin auth" }, 403);

		const body = await read_json(c.req);
		const parsed = update_analysis_template_body.safeParse(body);
		if (!parsed.success) return wire_err({ code: "invalid_body", issues: parsed.error.issues }, 400);

		const result = await update_analysis_template(deps.db, { id: c.req.param("id"), ...parsed.data });
		if (!result.ok) return wire_err(result.error);
		return json_ok(result.value);
	});

	app.delete("/analysis-templates/:id", async (c) => {
		const deps = c.get("deps");
		const auth_result = await apply_auth(deps, c.req.raw);
		if (auth_result instanceof Response) return auth_result;
		if (auth_result.identity.kind !== "admin")
			return wire_err({ code: "forbidden", message: "analysis template management requires admin auth" }, 403);

		const parsed = list_analysis_templates_query.safeParse(c.req.query());
		if (!parsed.success) return wire_err({ code: "invalid_query", issues: parsed.error.issues }, 400);

		const result = await delete_analysis_template(deps.db, { id: c.req.param("id"), owner_id: parsed.data.owner_id });
		if (!result.ok) return wire_err(result.error);
		return json_ok({ deleted: true });
	});

	// ─── Artifact upload routes ─────────────────────────────────────
	//
	// `POST /artifacts/blob` — accepts an `application/octet-stream`
	// body and stores it in a named corpus store. Returns the assigned
	// version, content hash, and the `<store_id>/<content_hash>` ref the
	// CLI uses when building the manifest body.
	//
	// `POST /artifacts/version-set` — accepts a JSON `VersionSetManifest`
	// body and stores it via `version_set_store(...).put(...)`. Returns
	// the corpus version (`version_set_id`).
	//
	// Both routes are gated by `auth.check(request)` reading
	// `env.PIPELINES_TOKEN`.

	app.post("/artifacts/blob", async (c) => apply_artifact_blob(c.req.raw, c.get("deps")));
	app.post("/artifacts/version-set", async (c) => apply_artifact_version_set(c.req.raw, c.get("deps")));

	app.get("/health", (c) => {
		// The one unauthenticated read: it says whether config is complete,
		// never which binding is absent (that goes to the Worker log).
		// `config_ok` false ⇒ 503 so smoke checks and the deploy script
		// treat a half-configured orchestrator as down, not degraded-ok.
		const verdict = validate_env(c.env);
		if (!verdict.ok) console.warn("[pipelines] incomplete config:", verdict.missing.join(", "));
		return c.json(
			{
				status: verdict.ok ? "ok" : "degraded",
				timestamp: new Date().toISOString(),
				config_ok: verdict.ok,
				// Always empty: smoke clients require the field.
				missing: [],
			},
			verdict.ok ? 200 : 503,
		);
	});

	return app;
};

const MAX_BLOB_SIZE_BYTES = 25 * 1024 * 1024; // 25 MiB — generous for worker bundles + assets
const BLOB_STORE_ID_PATTERN = /^[a-z0-9-]{1,64}$/;

const apply_auth = async (deps: RoutesDeps, request: Request): Promise<{ identity: AuthIdentity } | Response> => {
	if (deps.auth === undefined) {
		// Fail closed: with no auth gate wired, NO mutating route may run.
		return wire_err({ code: "auth_unavailable", message: "auth gate not configured on this Worker" }, 503);
	}
	const check = await deps.auth.check(request);
	if (!check.ok) {
		const status = check.error.code === "auth_unavailable" ? 503 : 401;
		return wire_err(check.error, status);
	}
	const identity = check.value;
	if (identity.kind === "session") {
		const trusted = await is_operator_session(deps.db, deps.operators, {
			trust_policy_id: identity.trust_policy_id,
			subject: identity.oidc.sub,
		});
		if (!trusted) return wire_err({ code: "operator_required", message: "session was not minted for an operator" });
	}
	return { identity };
};

/** Refuses a package no operator owns; `null` when allowed. */
const operator_package_check = async (deps: RoutesDeps, package_id: string): Promise<Response | null> => {
	const permitted = await require_operator_package(deps.db, deps.operators, package_id);
	if (permitted.ok) return null;
	if (permitted.error.kind !== "forbidden") return wire_err(permitted.error);
	return wire_err({ code: "operator_required", message: `package ${package_id} is not owned by an operator` });
};

const ACTOR_HEADER = "x-devpad-actor";
const ACTOR_CHANNEL_HEADER = "x-devpad-actor-channel";
export const HUMAN_ACTOR_CHANNEL = "user";

/**
 * Session-identity policy for run/package mutations. Admin pass through
 * untouched; sessions must hold `scope` and (when `package_id` is given)
 * have that package in their allowed `package_ids`. Error shapes match
 * `POST /runs` / `POST /runs/:id/events`. Returns `null` when allowed.
 */
const session_scope_check = (identity: AuthIdentity, scope: string, package_id: string | null): Response | null => {
	if (identity.kind !== "session") return null;
	if (!identity.scope.includes(scope))
		return wire_err({ code: "insufficient_scope", required: scope, granted: identity.scope }, 403);
	return package_id === null ? null : session_package_check(identity, package_id);
};

/** Admin passes; a session only for a package it was minted for. Returns `null` when allowed. */
const session_package_check = (identity: AuthIdentity, package_id: string): Response | null => {
	if (identity.kind !== "session" || identity.package_ids.includes(package_id)) return null;
	return wire_err({ code: "package_scope_mismatch", package_id, allowed_package_ids: identity.package_ids }, 403);
};

/**
 * Gate for HUMAN-ONLY decisions (manual-gate run approvals, grant
 * approve/deny). Only the devpad main Worker may act on behalf of a
 * human: it authenticates the user itself, checks package ownership,
 * and forwards with the admin bearer plus two headers:
 *
 *   `X-Devpad-Actor: <devpad user id>`        — who approved
 *   `X-Devpad-Actor-Channel: user | api | check` — how the user was
 *                                               authenticated upstream
 *                                               (only `user` is human)
 *
 * The headers are honoured ONLY for the `admin` identity (the devpad
 * Worker's bearer); session identities (GitHub Actions OIDC) are CI
 * machines and can never represent a human, so they are rejected with
 * `human_approval_required` regardless of headers. The recorded
 * approver is always the header value — never a request-body field.
 */
const require_human_actor = async (deps: RoutesDeps, request: Request): Promise<{ actor: string } | Response> => {
	const auth_result = await apply_auth(deps, request);
	if (auth_result instanceof Response) return auth_result;

	if (auth_result.identity.kind !== "admin")
		return wire_err(
			{ code: "human_approval_required", message: "manual decisions may only be forwarded by admin auth" },
			403,
		);

	const actor = request.headers.get(ACTOR_HEADER)?.trim() ?? "";
	if (actor === "")
		return wire_err({ code: "human_approval_required", message: `missing ${ACTOR_HEADER} header` }, 403);
	if (!is_operator(deps.operators, actor))
		return wire_err({ code: "operator_required", message: "only an operator may decide" });

	if (request.headers.get(ACTOR_CHANNEL_HEADER) !== HUMAN_ACTOR_CHANNEL)
		return wire_err({ code: "human_approval_required", message: `${ACTOR_CHANNEL_HEADER} header must be "user"` }, 403);

	return { actor };
};

const apply_oidc_exchange = async (request: Request, deps: RoutesDeps): Promise<Response> => {
	if (deps.oidc === undefined) {
		return wire_err({ code: "auth_unavailable", message: "OIDC exchange not configured on this Worker" }, 503);
	}
	let body: unknown = null;
	try {
		const parsed_body: unknown = await request.json();
		body = parsed_body;
	} catch (error) {
		console.warn(
			"[pipelines] oidc exchange body was not JSON:",
			error instanceof Error ? error.message : String(error),
		);
		body = null;
	}
	const parsed = oidc_exchange_body.safeParse(body);
	if (!parsed.success) return wire_err({ code: "invalid_request", issues: parsed.error.issues }, 400);

	const result = await exchange_oidc_for_session(
		{
			db: deps.db,
			operators: deps.operators,
			verify_oidc: deps.oidc.verify_oidc,
			sign_session: deps.oidc.sign_session,
			now: () => new Date(),
			new_jti: () => crypto.randomUUID(),
		},
		parsed.data,
	);
	if (!result.ok) return wire_err(result.error);

	if (deps.pulse !== undefined) {
		await caught_fallback(
			deps.pulse.emit({
				event: "oidc_exchange",
				trust_policy_id: result.value.trust_policy_id,
				package_id: result.value.package_ids[0] ?? null,
				scope: result.value.scope,
				status: "ok",
			}),
			undefined,
			"pulse emit failed for oidc_exchange",
		);
	}

	return json_ok({
		session_token: result.value.session_token,
		expires_at: result.value.expires_at.toISOString(),
		scope: result.value.scope,
		package_ids: result.value.package_ids,
		trust_policy_id: result.value.trust_policy_id,
	});
};

const apply_artifact_blob = async (request: Request, deps: RoutesDeps): Promise<Response> => {
	const auth_result = await apply_auth(deps, request);
	if (auth_result instanceof Response) return auth_result;
	const identity = auth_result.identity;

	if (deps.backend === undefined)
		return wire_err({ code: "backend_unavailable", message: "corpus backend not configured" }, 503);

	const store_id = request.headers.get("x-store-id");
	if (store_id === null || !BLOB_STORE_ID_PATTERN.test(store_id) || store_id === "version-sets") {
		return wire_err({ code: "invalid_store_id", message: "x-store-id header required: [a-z0-9-]{1,64}" }, 400);
	}

	// Phase 15: When session identity, require artifacts:upload scope
	if (identity.kind === "session" && !identity.scope.includes("artifacts:upload")) {
		return wire_err({ code: "insufficient_scope", required: "artifacts:upload", granted: identity.scope }, 403);
	}

	const content_length = Number(request.headers.get("content-length") ?? "0");
	if (content_length > MAX_BLOB_SIZE_BYTES) {
		return wire_err(
			{
				code: "payload_too_large",
				message: `body exceeds ${String(MAX_BLOB_SIZE_BYTES)} bytes`,
				limit: MAX_BLOB_SIZE_BYTES,
			},
			413,
		);
	}

	const buffer = await caught_fallback(request.arrayBuffer(), null, "could not read request body");
	if (buffer === null) return wire_err({ code: "invalid_body", message: "could not read body" }, 400);
	if (buffer.byteLength > MAX_BLOB_SIZE_BYTES)
		return wire_err(
			{
				code: "payload_too_large",
				message: `body exceeds ${String(MAX_BLOB_SIZE_BYTES)} bytes`,
				limit: MAX_BLOB_SIZE_BYTES,
			},
			413,
		);

	const bytes = new Uint8Array(buffer);
	const content_hash = await sha256_hex(bytes);
	const version = generate_version();
	const data_key = `${store_id}/${content_hash}`;

	const put_data = await deps.backend.data.put(data_key, bytes);
	if (!put_data.ok) return wire_err({ code: "storage_error", message: format_corpus_error(put_data.error) });

	const meta = {
		store_id,
		version,
		parents: [],
		created_at: new Date(),
		content_hash,
		content_type: "application/octet-stream" as const,
		size_bytes: bytes.byteLength,
		data_key,
	};
	const put_meta = await deps.backend.metadata.put(meta);
	if (!put_meta.ok) return wire_err({ code: "storage_error", message: format_corpus_error(put_meta.error) });

	if (deps.pulse !== undefined)
		await caught_fallback(
			deps.pulse.emit({ event: "artifact_uploaded", store_id, content_hash, kind: "blob" }),
			undefined,
			"pulse emit failed for artifact_uploaded",
		);

	return json_ok({ version, content_hash, store_id, ref: data_key });
};

/**
 * Find the most recent existing version-set for a package — used to
 * stamp `parents` on a fresh put so `store.lineage(version)` walks back
 * through history. Without this the lineage chain is always [self] and
 * rollback can't find a predecessor.
 *
 * Cloudflare backend `metadata.list` orders by `created_at DESC` and
 * filters by tag in-memory after the query. The memory backend ignores
 * `opts.tags` entirely and yields in insertion order. To be robust
 * against both we iterate the whole stream, post-filter by the `pkg:*`
 * tag, and pick the max-by-`created_at`. Cap iteration at a sane bound
 * so a runaway store doesn't stall the route.
 *
 * "Latest" here = latest uploaded, not latest successfully deployed.
 * Phase 11+ can refine if rolling forward over a broken predecessor
 * becomes a real concern.
 */
const PARENT_LOOKUP_SCAN_LIMIT = 256;
const latest_version_for_package = async (backend: Backend, package_name: string): Promise<string | null> => {
	const pkg_tag = `pkg:${package_name}`;
	let best: SnapshotMeta | null = null;
	let scanned = 0;
	for await (const meta of backend.metadata.list("version-sets", { tags: [pkg_tag] })) {
		if (!meta.tags?.includes(pkg_tag)) continue;
		if (best === null || meta.created_at > best.created_at) best = meta;
		scanned += 1;
		if (scanned >= PARENT_LOOKUP_SCAN_LIMIT) break;
	}
	return best === null ? null : best.version;
};

const apply_artifact_version_set = async (request: Request, deps: RoutesDeps): Promise<Response> => {
	const auth_result = await apply_auth(deps, request);
	if (auth_result instanceof Response) return auth_result;
	const identity = auth_result.identity;

	if (deps.backend === undefined)
		return wire_err({ code: "backend_unavailable", message: "corpus backend not configured" }, 503);

	let body: unknown = null;
	try {
		const parsed_body: unknown = await request.json();
		body = parsed_body;
	} catch (error) {
		console.warn("[pipelines] version-set body was not JSON:", error instanceof Error ? error.message : String(error));
		body = null;
	}
	if (body === null) return wire_err({ code: "invalid_body", message: "request body is not valid JSON" }, 400);

	const parsed = VersionSetManifestSchema.safeParse(body);
	if (!parsed.success) return wire_err({ code: "invalid_manifest", issues: parsed.error.issues }, 400);

	const manifest = parsed.data;

	// Phase 15: When session identity, require artifacts:upload scope and package membership
	if (identity.kind === "session") {
		if (!identity.scope.includes("artifacts:upload")) {
			return wire_err({ code: "insufficient_scope", required: "artifacts:upload", granted: identity.scope }, 403);
		}
		if (!identity.package_ids.includes(manifest.package)) {
			return wire_err(
				{ code: "package_scope_mismatch", package_id: manifest.package, allowed_package_ids: identity.package_ids },
				403,
			);
		}
	}

	const refused = await operator_package_check(deps, manifest.package);
	if (refused !== null) return refused;

	const store = version_set_store(deps.backend);

	// Look up the most recent existing version-set for this package so we
	// can stamp it as a parent — needed for `store.lineage` to walk back
	// through history, which the rollback route relies on.
	const parent_version = await latest_version_for_package(deps.backend, manifest.package);
	const put = await store.put(
		manifest,
		parent_version === null
			? undefined
			: {
					parents: [{ store_id: "version-sets", version: parent_version, role: "predecessor" }],
				},
	);
	if (!put.ok) return wire_err({ code: "storage_error", message: format_corpus_error(put.error) });

	if (deps.pulse !== undefined)
		await caught_fallback(
			deps.pulse.emit({
				event: "artifact_uploaded",
				store_id: "version-sets",
				content_hash: put.value.content_hash,
				kind: "version_set",
				package: manifest.package,
			}),
			undefined,
			"pulse emit failed for version_set upload",
		);

	return json_ok({
		version_set_id: put.value.version,
		content_hash: put.value.content_hash,
		package: manifest.package,
	});
};

const format_corpus_error = (e: { kind: string; message?: string; cause?: { message?: string } }): string => {
	if (e.message !== undefined) return e.message;
	if (e.cause?.message !== undefined) return e.cause.message;
	return e.kind;
};

const sha256_hex = async (bytes: Uint8Array): Promise<string> => {
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	const view = new Uint8Array(digest);
	let out = "";
	for (let i = 0; i < view.length; i++) out += view[i].toString(16).padStart(2, "0");
	return out;
};

/**
 * Generate a time-sortable lexicographic version id. Mirrors the corpus
 * default — a millisecond timestamp + 6 random hex chars — but kept
 * local so the route handler doesn't reach into corpus internals.
 */
const generate_version = (): string => {
	const ts = Date.now().toString(36).padStart(9, "0");
	const rand = Math.floor(Math.random() * 0xffffff)
		.toString(16)
		.padStart(6, "0");
	return `v_${ts}_${rand}`;
};

/**
 * Forward a Durable Object subrequest back to the HTTP client without
 * double-wrapping its envelope. The DO returns the same
 * `{ ok, value | error }` shape as this route layer; on error we
 * unwrap and re-emit via {@link wire_err} so the discriminator is
 * normalised to `code` and the response is single-wrapped.
 */
const normalise_do_response = async (
	response: Response,
	context?: { run_id?: string; route?: string },
): Promise<Response> => {
	const text = await response.text();
	if (response.status < 400) {
		return new Response(text, { status: response.status, headers: { "content-type": "application/json" } });
	}
	const parsed =
		text === ""
			? null
			: ((): unknown => {
					try {
						return JSON.parse(text);
					} catch (error) {
						console.warn(
							"[pipelines] upstream error body was not JSON:",
							error instanceof Error ? error.message : String(error),
						);
						return null;
					}
				})();
	return wire_err(parsed, response.status, context);
};

/**
 * Rebuild the ResolvedPlan that the DO needs.
 *
 * Orchestrated runs (version_set target): re-run `resolve_run_plan` from
 * the template + manifest via the providers.
 *
 * External runs (#155, commit target): the fixed plan is derived purely
 * from the package row's validated `external_target` — no manifest,
 * template, or lineage is involved, so the reconstruction can never need
 * those providers. `null` everywhere means "cannot reconstruct" and the
 * caller surfaces `plan_unavailable`.
 *
 * Phase 2 can collapse this into reading the snapshot directly off
 * the row.
 */
const reconstruct_plan_for_run = async (deps: RoutesDeps, run: PipelineRun): Promise<ResolvedPlan | null> => {
	const target = run_target_of(run);
	if (target === null) return null;
	if (target.kind === "commit") {
		const external_target = await parse_external_target_from_package(deps.db, run.package_id);
		if (!external_target.ok) return null;
		return external_plan(external_target.value, target.commit_sha, run.kind);
	}
	const manifest = await deps.manifests.get(target.version_set_id);
	if (manifest === null) return null;
	const template = await deps.templates.resolve(run.package_id, target.version_set_id);
	if (template === null) return null;
	const previous_version_set_id = await deps.lineage.previous(run.package_id, target.version_set_id);
	return resolve_run_plan({
		template,
		manifest,
		version_set_id: target.version_set_id,
		previous_version_set_id,
	});
};

/**
 * Locate the deploy-mode payload for `package_id` — resolves the package
 * row, demands `deploy_mode: external`, and parses `external_target`
 * through the boundary schema.
 */
const parse_external_target_from_package = async (
	db: Database,
	package_id: string,
): Promise<Result<ExternalTarget, ServiceError>> => {
	const pkg = await get_package(db, package_id);
	if (!pkg.ok) return err(pkg.error);
	if (pkg.value.deploy_mode !== "external") {
		return err({
			kind: "validation_error",
			field: "deploy_mode",
			message: `package ${package_id} is not in external deploy mode`,
		});
	}
	return parse_external_target(pkg.value.external_target);
};

/**
 * The commit SHA of the most recent `completed` external run for the
 * package, excluding the source run itself. External-rollback target —
 * `null` means there is nothing to roll back to.
 */
const previous_completed_commit = async (db: Database, source: PipelineRun): Promise<string | null> => {
	const rows = await db
		.select({ id: pipeline_run.id, commit_sha: pipeline_run.commit_sha })
		.from(pipeline_run)
		.where(and(eq(pipeline_run.package_id, source.package_id), eq(pipeline_run.status, "completed")))
		.orderBy(desc(pipeline_run.created_at));
	const previous = rows.find((r) => r.id !== source.id && r.commit_sha !== null && r.commit_sha !== source.commit_sha);
	return previous?.commit_sha ?? null;
};

/**
 * External rollback branch (#155): the human gate has already been
 * verified by the route. Cancels a non-terminal source, then creates a
 * rollback run whose target is the previous completed run's SHA — the
 * advance performs the production dispatch through the claim path.
 */
const apply_external_rollback = async (deps: RoutesDeps, source: PipelineRun, actor: string): Promise<Response> => {
	const previous_commit = await previous_completed_commit(deps.db, source);
	if (previous_commit === null) {
		return wire_err({ code: "no_previous_commit", run_id: source.id, package_id: source.package_id }, 400);
	}

	// Refuse before the source is cancelled: a rollback that cannot
	// dispatch must leave the source run untouched.
	const live = await require_unarchived(deps.db, source.package_id);
	if (!live.ok) return wire_err(live.error);
	const target = await parse_external_target_from_package(deps.db, source.package_id);
	if (!target.ok) return wire_err(target.error, target.error.kind === "not_found" ? 404 : 400);
	const granted = await require_dispatch_grant(deps.db, source.package_id, target.value);
	if (!granted.ok) return wire_err(granted.error);

	if (!is_terminal_status(source.status)) {
		const source_plan = await reconstruct_plan_for_run(deps, source);
		if (source_plan !== null) {
			await caught_fallback(
				do_call(deps, source.id, "cancel", { plan: source_plan }),
				null,
				"best-effort source cancel failed",
			);
		}
	}

	const created = await create_external_run(deps.db, {
		package_id: source.package_id,
		commit_sha: previous_commit,
		external_target: target.value,
		kind: "rollback",
	});
	if (!created.ok) return wire_err(created.error);

	return finish_rollback_response(
		deps,
		created.value,
		{ kind: "commit", commit_sha: previous_commit },
		source.id,
		actor,
	);
};

/**
 * Drive the freshly-created rollback run and shape the wire envelope —
 * shared tail of the orchestrated + external rollback branches.
 */
const finish_rollback_response = async (
	deps: RoutesDeps,
	created: { run: { id: string; status: PipelineRun["status"]; kind: PipelineRun["kind"] }; plan: ResolvedPlan },
	target: RunTarget,
	source_run_id: string,
	actor?: string,
): Promise<Response> => {
	const { run, plan } = created;
	const advance_res = await do_call(deps, run.id, "advance", { plan, ...(actor !== undefined ? { actor } : {}) });
	let advance_body: unknown = null;
	try {
		const advance_json: unknown = await advance_res.json();
		advance_body = advance_json;
	} catch (error) {
		console.warn(
			"[pipelines] advance response body was not JSON:",
			error instanceof Error ? error.message : String(error),
		);
		advance_body = null;
	}
	if (advance_res.status >= 400)
		return wire_err(advance_body, advance_res.status, { run_id: run.id, route: "rollback" });

	return json_ok({
		run_id: run.id,
		status: run.status,
		kind: run.kind,
		...(target.kind === "commit"
			? { target_commit_sha: target.commit_sha }
			: { target_version_set_id: target.version_set_id }),
		source_run_id,
		plan,
		advance: advance_body,
	});
};
