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
	// v2.4 (task A3.5) — vault's `GitHubVault` entrypoint. Absent until the
	// vault PR is deployed; the vault action executor treats a missing binding
	// as "vault actions not configured" (permanent failure, not a retry loop).
	VAULT_GITHUB: vault_github_binding.optional(),
} as const;

// devpad-inbox (task 1.2, AD-2/AD-21 r3) — the GitHub App credential set.
// Vars vs secrets per kind below; the set is ALL-OR-NONE in BOTH
// environments (one shared `github_app_env_fields` group + refinement — a
// partial set is a misconfiguration, surfaced by `/health`). Production
// binds the production App; preview MAY bind the separate `devpad-staging`
// App. Preview's App id/slug/client_id must DIFFER from production's —
// checked statically by `config:preflight` (scripts/config-contract.ts).
const GITHUB_APP_FIELDS = [
	"GITHUB_APP_ID",
	"GITHUB_APP_SLUG",
	"GITHUB_APP_CLIENT_ID",
	"GITHUB_APP_PRIVATE_KEY",
	"GITHUB_APP_WEBHOOK_SECRET",
	"GITHUB_APP_CLIENT_SECRET",
] as const;

const github_app_env_fields = {
	GITHUB_APP_ID: nonempty_string.optional(),
	GITHUB_APP_SLUG: nonempty_string.optional(),
	GITHUB_APP_CLIENT_ID: nonempty_string.optional(),
	GITHUB_APP_PRIVATE_KEY: nonempty_string.optional(),
	GITHUB_APP_WEBHOOK_SECRET: nonempty_string.optional(),
	GITHUB_APP_CLIENT_SECRET: nonempty_string.optional(),
} as const;

// devpad-inbox (task 6.6) — optional per-repo hourly issue-create cap, a
// positive integer string, valid in BOTH environments. Absent → the
// built-in default; a malformed value ("0", "abc", "-3") is a
// misconfiguration — `/health` names it — never a silent clamp.
const MIRROR_CAP_PATTERN = /^[1-9][0-9]*$/;
export const DEFAULT_MIRROR_CREATE_CAP = 30;
export const mirror_create_cap_var = z
	.string()
	.regex(MIRROR_CAP_PATTERN, "must be a positive integer string (per-repo hourly issue-create cap)");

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

/**
 * All-or-none guard over the GitHub App credential set: every name absent
 * (or every name present) is fine; a partial set adds one issue per ABSENT
 * name so `/health`'s `missing` list carries binding NAMES only, like every
 * other violation.
 */
const require_all_or_none_github_app = (env: Record<string, unknown>, ctx: z.RefinementCtx): void => {
	const present_count = GITHUB_APP_FIELDS.filter((name) => present(env[name])).length;
	if (present_count === 0 || present_count === GITHUB_APP_FIELDS.length) return;
	for (const name of GITHUB_APP_FIELDS) {
		if (!present(env[name]))
			ctx.addIssue({
				code: "custom",
				path: [name],
				message: "GITHUB_APP_* credentials are all-or-none in this environment (partial set is a misconfiguration)",
			});
	}
};

const production_env_object = z.object({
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
	// Comma-separated devpad user ids allowed to write to the orchestrator
	// (core's `operators.ts`). Without it nobody can. Production only.
	PIPELINES_OPERATOR_IDS: nonempty_string,

	// devpad-inbox (task 6.6) — optional per-repo hourly mirror-create cap,
	// valid in both environments (absent → DEFAULT_MIRROR_CREATE_CAP).
	GITHUB_MIRROR_CREATES_PER_REPO_HOUR: mirror_create_cap_var.optional(),

	// bindings
	...shared_binding_fields,

	// optional by design
	...optional_fields,
	...github_app_env_fields,
});

export const production_env_schema = production_env_object.superRefine(require_all_or_none_github_app);

export const preview_env_object = z.object({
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
	PIPELINES_OPERATOR_IDS: nonempty_string.optional(),
	PULSE_DEVPAD_INGEST_KEY: z.undefined(),

	// devpad-inbox (AD-21 r3, task 6.6) — the SAME all-or-none GitHub App
	// group as production (shared `github_app_env_fields` + refinement).
	// Preview binds the separate `devpad-staging` App; its id/slug/client_id
	// must differ from production's — enforced statically by
	// `config:preflight`, which compares the two wrangler.toml var sets.
	...github_app_env_fields,

	// devpad-inbox (task 6.6) — mirror-create cap, valid in both environments.
	GITHUB_MIRROR_CREATES_PER_REPO_HOUR: mirror_create_cap_var.optional(),

	// bindings ([[env.preview.d1_databases]] / r2 / queues / services)
	...shared_binding_fields,

	// optional by design
	...optional_fields,
});

export const preview_env_schema = preview_env_object.superRefine(require_all_or_none_github_app);

export type EnvCheck = {
	ok: boolean;
	missing: string[];
};

const env_check_ok: EnvCheck = { ok: true, missing: [] };

const missing_names = (error: z.ZodError): string[] => {
	const names = error.issues.map((issue) => issue.path.map(String).join("."));
	return [...new Set(names)].toSorted();
};

const check_against = (schema: z.ZodTypeAny, env: unknown): EnvCheck => {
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
	GITHUB_APP_ID: "var",
	GITHUB_APP_SLUG: "var",
	GITHUB_APP_CLIENT_ID: "var",
	GITHUB_MIRROR_CREATES_PER_REPO_HOUR: "var",
	GITHUB_APP_PRIVATE_KEY: "secret",
	GITHUB_APP_WEBHOOK_SECRET: "secret",
	GITHUB_APP_CLIENT_SECRET: "secret",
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
	PIPELINES_OPERATOR_IDS: "secret",
	DB: "d1",
	BLOG_CORPUS_BUCKET: "r2",
	MEDIA_CORPUS_BUCKET: "r2",
	DOCS_CORPUS_BUCKET: "r2",
	HOOKS_QUEUE: "queue",
	PIPELINES_SESSIONS: "service",
	VAULT_GITHUB: "service",
} as const satisfies Record<keyof typeof production_env_object.shape, BindingKind>;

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
		env === "production" ? production_env_object.shape : preview_env_object.shape;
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

// devpad-inbox (task 1.2, AD-2) — the typed GitHub App config. Vars +
// secrets read only through `middleware/config.ts`; absent credentials are
// the `not_configured` variant (routes 501, cron no-ops), never `undefined`
// fields to null-check ad hoc.
export const github_app_config_schema = z.object({
	app_id: z.string(),
	slug: z.string(),
	client_id: z.string(),
	private_key: z.string(),
	webhook_secret: z.string(),
	client_secret: z.string(),
	// devpad-inbox (task 6.6) — per-repo hourly issue-create cap. Always a
	// number on the configured variant: `github_app_setting` applies
	// `DEFAULT_MIRROR_CREATE_CAP` when the var is absent or malformed (a
	// malformed var is still flagged by `validate_env`, so the misconfig is
	// visible on `/health` while the runtime stays total).
	mirror_create_cap_per_repo_hour: z.number().int().positive(),
});

export type GitHubAppConfig = z.infer<typeof github_app_config_schema>;

export type GitHubAppSetting = GitHubAppConfig | { kind: "not_configured" };

export const github_app_setting_schema = z.union([
	github_app_config_schema,
	z.object({ kind: z.literal("not_configured") }),
]);

const mirror_create_cap_of = (raw: unknown): number =>
	typeof raw === "string" && MIRROR_CAP_PATTERN.test(raw) ? Number(raw) : DEFAULT_MIRROR_CREATE_CAP;

/**
 * Build the setting from the worker env (all six App fields optional here —
 * `validate_env` already flags a partial set in EITHER environment; a
 * partial set in dev/test degrades to `not_configured` rather than
 * half-configured). The mirror cap rides along: absent or malformed →
 * `DEFAULT_MIRROR_CREATE_CAP`.
 */
export const github_app_setting = (env: {
	readonly [K in (typeof GITHUB_APP_FIELDS)[number] | "GITHUB_MIRROR_CREATES_PER_REPO_HOUR"]?: unknown;
}): GitHubAppSetting => {
	const values = {
		app_id: env.GITHUB_APP_ID,
		slug: env.GITHUB_APP_SLUG,
		client_id: env.GITHUB_APP_CLIENT_ID,
		private_key: env.GITHUB_APP_PRIVATE_KEY,
		webhook_secret: env.GITHUB_APP_WEBHOOK_SECRET,
		client_secret: env.GITHUB_APP_CLIENT_SECRET,
		mirror_create_cap_per_repo_hour: mirror_create_cap_of(env.GITHUB_MIRROR_CREATES_PER_REPO_HOUR),
	};
	if (Object.values(values).some((value) => value === undefined || value === null || value === "")) {
		return { kind: "not_configured" };
	}
	const parsed = github_app_config_schema.safeParse(values);
	return parsed.success ? parsed.data : { kind: "not_configured" };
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
	pipelines_operator_ids: z.string().optional(),
	// devpad-inbox (task 1.2, AD-2) — replaces the removed `github_webhook_secret`.
	github_app: github_app_setting_schema,
});

export const oauth_secrets_schema = z.object({
	github_client_id: z.string(),
	github_client_secret: z.string(),
	reddit_client_id: z.string(),
	reddit_client_secret: z.string(),
	twitter_client_id: z.string(),
	twitter_client_secret: z.string(),
});
