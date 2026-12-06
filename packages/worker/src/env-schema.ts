import { z } from "zod";
// Explicit module import (not ambient `types`) so this file also typechecks
// under the root tsconfig (types: ["bun"]) — scripts/config-contract.ts
// imports the binding metadata below.
import type { D1Database, Queue, R2Bucket } from "@cloudflare/workers-types";
import type { GitHubVaultBinding, HooksQueueMessage, PipelinesSessionsBinding } from "@devpad/schema/bindings";

/**
 * Main-Worker environment schema (phase 3, task 3.1a).
 *
 * ONE Zod schema per environment over the real binding set from
 * `wrangler.toml` plus the secrets documented there. `validate_env` returns
 * binding NAMES only — never values — so the result is safe to surface in
 * the unauthenticated `/health` response.
 *
 * Environments other than `production`/`preview` (bun dev, `bun test`,
 * `ENVIRONMENT: "test"`) are permissive: the dev path has no real `c.env`
 * bindings at all and the injected-config path never goes through here.
 */

const nonempty_string = z.string().min(1);
const url_string = z.string().url();

const present = (value: unknown) => value !== undefined && value !== null;

const d1_binding = z.custom<D1Database>(present);
const r2_binding = z.custom<R2Bucket>(present);
const queue_binding = z.custom<Queue<HooksQueueMessage>>(present);
const sessions_binding = z.custom<PipelinesSessionsBinding>(present);
const vault_github_binding = z.custom<GitHubVaultBinding>(present);

const oauth_secret_fields = {
	GITHUB_CLIENT_ID: nonempty_string,
	GITHUB_CLIENT_SECRET: nonempty_string,
	JWT_SECRET: nonempty_string,
	ENCRYPTION_KEY: nonempty_string,
} as const;

const optional_fields = {
	// Media-platform OAuth apps. Never provisioned on either environment (the
	// live contract proved it) — an absent pair just leaves that platform's
	// connect flow unconfigured.
	REDDIT_CLIENT_ID: nonempty_string.optional(),
	REDDIT_CLIENT_SECRET: nonempty_string.optional(),
	TWITTER_CLIENT_ID: nonempty_string.optional(),
	TWITTER_CLIENT_SECRET: nonempty_string.optional(),
	GIT_SHA: nonempty_string.optional(),
	// v2.4 (task A3.6) — inbound GitHub webhook signing secret. Absent means
	// the receiver rejects with a clean 501, not a crash (user ops prerequisite).
	GITHUB_WEBHOOK_SECRET: nonempty_string.optional(),
	// v2.4 (task A3.5) — vault's `GitHubVault` entrypoint. Absent until the
	// vault PR is deployed; the vault action executor treats a missing binding
	// as "vault actions not configured" (permanent failure, not a retry loop).
	VAULT_GITHUB: vault_github_binding.optional(),
} as const;

const shared_binding_fields = {
	DB: d1_binding,
	BLOG_CORPUS_BUCKET: r2_binding,
	MEDIA_CORPUS_BUCKET: r2_binding,
	DOCS_CORPUS_BUCKET: r2_binding,
	HOOKS_QUEUE: queue_binding,
	// phase 3 (task 3.1a) — the orchestrator's `PipelinesSessionEndpoint`
	// service binding (wrangler.toml `[[services]]` / `[[env.preview.services]]`).
	// Required in BOTH environments: preview binds the production orchestrator
	// singleton for session introspection only, while the pipelines proxy
	// itself stays unconfigured there (no PIPELINES_TOKEN secret on preview).
	PIPELINES_SESSIONS: sessions_binding,
} as const;

export const production_env_schema = z.object({
	ENVIRONMENT: z.literal("production"),

	// vars ([vars] in wrangler.toml)
	API_URL: url_string,
	FRONTEND_URL: url_string,
	PULSE_API_BASE: url_string,
	DEVPAD_PROJECT_ID: nonempty_string,
	PIPELINES_API_BASE: url_string,

	// secrets (`wrangler secret put`, production)
	...oauth_secret_fields,
	PULSE_INTERNAL_KEY: nonempty_string,
	PULSE_DEVPAD_INGEST_KEY: nonempty_string,
	// v2.4 (task A3.4) — orchestrator admin bearer for the pipelines proxy +
	// the hook pipeline action. Production only.
	PIPELINES_TOKEN: nonempty_string,

	// bindings
	...shared_binding_fields,

	// optional by design
	...optional_fields,
});

export const preview_env_schema = z.object({
	ENVIRONMENT: z.literal("preview"),

	// vars ([env.preview.vars] in wrangler.toml). wrangler does NOT inherit top-level
	// [vars] into preview, so PIPELINES_API_BASE is absent there. It stays
	// optional (harmless if declared): the pipelines proxy is degraded (503
	// pipelines_unreachable) without the production-only PIPELINES_TOKEN
	// secret either way, which is the designed staging behaviour.
	API_URL: url_string,
	FRONTEND_URL: url_string,
	PULSE_API_BASE: url_string,
	DEVPAD_PROJECT_ID: nonempty_string,
	PIPELINES_API_BASE: url_string.optional(),

	// secrets (`wrangler secret put <NAME> --env preview`). Preview is
	// read-only against production pulse and never talks to the orchestrator
	// with the admin bearer — these two are production-only BY DESIGN, so
	// their presence on preview is misconfiguration, not extra capability.
	...oauth_secret_fields,
	PULSE_INTERNAL_KEY: nonempty_string,
	PIPELINES_TOKEN: z.undefined(),
	PULSE_DEVPAD_INGEST_KEY: z.undefined(),

	// bindings ([[env.preview.d1_databases]] / r2 / queues / services)
	...shared_binding_fields,

	// optional by design
	...optional_fields,
});

export type EnvCheck = {
	ok: boolean;
	missing: string[];
};

const env_check_ok: EnvCheck = { ok: true, missing: [] };

const missing_names = (error: z.ZodError): string[] => {
	const names = error.issues.map((issue) => issue.path.map(String).join("."));
	return [...new Set(names)].toSorted();
};

const check_against = (schema: typeof production_env_schema | typeof preview_env_schema, env: unknown): EnvCheck => {
	const result = schema.safeParse(env);
	if (result.success) return env_check_ok;
	return { ok: false, missing: missing_names(result.error) };
};

export const validate_env = (env: unknown): EnvCheck => {
	const probe = z.object({ ENVIRONMENT: z.string() }).safeParse(env);
	if (!probe.success) return env_check_ok;
	if (probe.data.ENVIRONMENT === "production") return check_against(production_env_schema, env);
	if (probe.data.ENVIRONMENT === "preview") return check_against(preview_env_schema, env);
	return env_check_ok;
};

/**
 * Binding-kind metadata (phase 3, task 3.2): what `scripts/config-contract.ts`
 * checks the IaC sources (`wrangler.toml`) and the deployed Worker's live
 * bindings against. Keys are compile-checked against the production schema's
 * fields (`satisfies`), so adding a schema field without a kind entry fails
 * here instead of drifting silently. Kinds are identical for both
 * environments; the requirement per environment is DERIVED from the Zod
 * schema itself (`.optional()` → optional, `z.undefined()` → forbidden),
 * keeping a single source.
 */
export type BindingKind = "var" | "secret" | "d1" | "r2" | "do" | "service" | "queue";
export type Requirement = "required" | "optional" | "forbidden";
export type BindingSpec = { name: string; kind: BindingKind; requirement: Requirement };

const worker_binding_kinds = {
	ENVIRONMENT: "var",
	API_URL: "var",
	FRONTEND_URL: "var",
	PULSE_API_BASE: "var",
	DEVPAD_PROJECT_ID: "var",
	PIPELINES_API_BASE: "var",
	GIT_SHA: "var",
	GITHUB_WEBHOOK_SECRET: "secret",
	GITHUB_CLIENT_ID: "secret",
	GITHUB_CLIENT_SECRET: "secret",
	JWT_SECRET: "secret",
	ENCRYPTION_KEY: "secret",
	REDDIT_CLIENT_ID: "secret",
	REDDIT_CLIENT_SECRET: "secret",
	TWITTER_CLIENT_ID: "secret",
	TWITTER_CLIENT_SECRET: "secret",
	PULSE_INTERNAL_KEY: "secret",
	PULSE_DEVPAD_INGEST_KEY: "secret",
	PIPELINES_TOKEN: "secret",
	DB: "d1",
	BLOG_CORPUS_BUCKET: "r2",
	MEDIA_CORPUS_BUCKET: "r2",
	DOCS_CORPUS_BUCKET: "r2",
	HOOKS_QUEUE: "queue",
	PIPELINES_SESSIONS: "service",
	VAULT_GITHUB: "service",
} as const satisfies Record<keyof typeof production_env_schema.shape, BindingKind>;

/**
 * Requirement is derived from the field's own acceptance of `undefined`:
 * `z.undefined()` → forbidden (present = misconfiguration, e.g. preview
 * PIPELINES_TOKEN), `.optional()` wrappers → optional, everything else
 * → required. The binding fields use `present`-refining `z.custom`s, so
 * they derive as required, never accidentally optional via a bare
 * `z.unknown()` (which accepts undefined).
 */
const requirement_of = (field: z.ZodTypeAny): Requirement => {
	if (field.safeParse(undefined).success) return field instanceof z.ZodUndefined ? "forbidden" : "optional";
	return "required";
};

export const worker_binding_specs = (env: "production" | "preview"): BindingSpec[] => {
	const shape: Record<string, z.ZodTypeAny> =
		env === "production" ? production_env_schema.shape : preview_env_schema.shape;
	const kinds: Partial<Record<string, BindingKind>> = worker_binding_kinds;
	return Object.entries(shape).flatMap(([name, field]) => {
		const kind = kinds[name];
		if (kind === undefined) return [];
		return [{ name, kind, requirement: requirement_of(field) }];
	});
};

/**
 * The check principal's project allowlist (phase 3, task 3.1/3.4), keyed by
 * the `ENVIRONMENT` var. Project NAMES, resolved to owner + ids against the
 * local D1 by the check middleware. A code constant on purpose — there is no
 * env var or repo variable for it.
 */
export const check_project_allowlist: Readonly<Record<"production" | "preview", readonly string[]>> = {
	production: ["devpad", "chamber"],
	preview: ["devpad"],
};

/**
 * The media profile slugs the check principal may read (`GET
 * /api/v1/profiles/:slug/timeline` only), keyed like
 * `check_project_allowlist`. The slugs resolve against the check
 * principal's user — the allowlisted projects' owner. Preview has no
 * connected media profile, so it reads none.
 */
export const check_media_profile_allowlist: Readonly<Record<"production" | "preview", readonly string[]>> = {
	production: ["public-timeline"],
	preview: [],
};

/**
 * The runtime config the middleware hands to routes — `AppConfig`/`OAuthSecrets`
 * in `bindings.ts` are `z.infer`-derived from these two schemas, so the wire
 * shape has exactly one source.
 */
export const app_config_schema = z.object({
	environment: z.string(),
	api_url: z.string(),
	frontend_url: z.string(),
	jwt_secret: z.string(),
	encryption_key: z.string(),
	pulse_api_base: z.string().optional(),
	pulse_internal_key: z.string().optional(),
	pulse_devpad_ingest_key: z.string().optional(),
	devpad_project_id: z.string().optional(),
	git_sha: z.string().optional(),
	// v2.4 (task A3.4) — the pipeline action executor's target. Absent means
	// hooks configured with a `pipeline` action permanently fail (no
	// orchestrator to call), not a retry loop.
	pipelines_api_base: z.string().optional(),
	pipelines_token: z.string().optional(),
	github_webhook_secret: z.string().optional(),
});

export const oauth_secrets_schema = z.object({
	github_client_id: z.string(),
	github_client_secret: z.string(),
	reddit_client_id: z.string(),
	reddit_client_secret: z.string(),
	twitter_client_id: z.string(),
	twitter_client_secret: z.string(),
});
