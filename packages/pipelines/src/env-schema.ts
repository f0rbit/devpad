/**
 * @module pipelines/env-schema
 *
 * Single Zod source for the orchestrator's binding contract. `bindings.ts`
 * keeps the worker-facing TS types (resource handles, named-entrypoint RPC
 * surfaces); this schema is the runtime check behind `/health` and the
 * deploy guard in `infra.ts` — one place to add a binding so the type, the
 * health check, and the deploy guard cannot drift apart.
 *
 * Opaque runtime objects (D1, R2, DO namespace, service bindings) are
 * checked for PRESENCE only — their behaviour contracts live in the typed
 * structural surfaces in `bindings.ts`. String vars are shape-checked;
 * Secrets Store secrets are checked structurally for the `get()` read.
 *
 * Required vs optional, honestly:
 * - resource bindings, `ENVIRONMENT`, and the three deploy secrets are
 *   REQUIRED: a deployed orchestrator without any of them is broken. The
 *   deploy secrets are exactly `REQUIRED_DEPLOY_SECRETS`, which
 *   `infra.ts` refuses to deploy without (throw happens BEFORE any
 *   resource is declared — a half-provisioned deploy silently deletes
 *   the bound secret and breaks orchestration).
 * - `GITHUB` (external dispatch), `CF_ACCOUNT_ID`, the OIDC
 *   audience/issuer vars, and the #158 pulse trio are OPTIONAL: absence
 *   degrades typed behaviour (dispatcher error, `not_configured`
 *   summary), never a broken deploy.
 */

import { z } from "zod";

/** Presence check for opaque runtime objects — the value must exist. */
const binding = z.unknown().refine((value) => value !== undefined);

/** Structural match of Cloudflare's `SecretsStoreSecret` read surface. */
const secret_binding = z.object({
	get: z.function().returns(z.promise(z.string())),
});

export const pipeline_env_schema = z.object({
	DB: binding,
	CORPUS_BUCKET: binding,
	PIPELINE_RUNS: binding,
	// Vault passthroughs — `ANTHROPIC`/`PULSE` are default-entrypoint
	// fetchers; `CLOUDFLARE` is vault's `CloudflareVault` named entrypoint.
	ANTHROPIC: binding,
	PULSE: binding,
	CLOUDFLARE: binding,
	ENVIRONMENT: z.enum(["development", "staging", "production"]),
	// Comma-separated devpad user ids; see core's `operators.ts`.
	PIPELINES_OPERATOR_IDS: z.string().min(1),
	CF_API_TOKEN: secret_binding,
	PIPELINES_TOKEN: secret_binding,
	OIDC_SESSION_SIGNING_KEY: secret_binding,
	GITHUB: z.unknown().optional(),
	CF_ACCOUNT_ID: z.string().optional(),
	OIDC_EXPECTED_AUDIENCE: z.string().optional(),
	GITHUB_OIDC_ISSUER: z.string().optional(),
	PULSE_PROJECT_ID: z.string().optional(),
	PULSE_INGEST_KEY: secret_binding.optional(),
	PULSE_READ_KEY: secret_binding.optional(),
});

/**
 * The secrets `infra.ts` refuses to deploy without. Names are
 * compile-checked against the schema's fields, so renaming/removing a
 * schema field breaks here instead of silently dropping the guard.
 */
const deploy_required_secret_names = [
	"CF_API_TOKEN",
	"PIPELINES_TOKEN",
	"OIDC_SESSION_SIGNING_KEY",
] as const satisfies readonly (keyof typeof pipeline_env_schema.shape)[];

export const REQUIRED_DEPLOY_SECRETS = deploy_required_secret_names;

/** Everything `infra.ts` refuses to deploy without. */
export const REQUIRED_DEPLOY_ENV = [...REQUIRED_DEPLOY_SECRETS, "PIPELINES_OPERATOR_IDS"] as const;

/**
 * Binding-kind metadata (phase 3, task 3.2) for `scripts/config-contract.ts`
 * — the static preflight (infra.ts `bindings` keys) and the live CF-API
 * diff. The orchestrator is a Phase-12/13.C production singleton: exactly
 * one environment, no per-env requirement split.
 */
export type BindingKind = "var" | "secret" | "d1" | "r2" | "do" | "service" | "queue" | "secrets_store";
export type Requirement = "required" | "optional" | "forbidden";
export type BindingSpec = { name: string; kind: BindingKind; requirement: Requirement };

const pipeline_binding_kinds = {
	DB: "d1",
	CORPUS_BUCKET: "r2",
	PIPELINE_RUNS: "do",
	ANTHROPIC: "service",
	PULSE: "service",
	CLOUDFLARE: "service",
	GITHUB: "service",
	ENVIRONMENT: "var",
	PIPELINES_OPERATOR_IDS: "var",
	CF_ACCOUNT_ID: "var",
	OIDC_EXPECTED_AUDIENCE: "var",
	GITHUB_OIDC_ISSUER: "var",
	PULSE_PROJECT_ID: "var",
	CF_API_TOKEN: "secrets_store",
	PIPELINES_TOKEN: "secrets_store",
	OIDC_SESSION_SIGNING_KEY: "secrets_store",
	PULSE_INGEST_KEY: "secrets_store",
	PULSE_READ_KEY: "secrets_store",
} as const satisfies Record<keyof typeof pipeline_env_schema.shape, BindingKind>;

/**
 * Requirement derives from the field's acceptance of `undefined`: the
 * resource bindings are `z.unknown().refine(present)` (undefined FAILS →
 * required — a bare `z.unknown()` would wrongly derive as optional),
 * `.optional()` wrappers are optional.
 */
const requirement_of = (field: z.ZodTypeAny): Requirement => {
	if (field.safeParse(undefined).success) return "optional";
	return "required";
};

export const pipeline_binding_specs = (): BindingSpec[] => {
	const kinds: Partial<Record<string, BindingKind>> = pipeline_binding_kinds;
	return Object.entries(pipeline_env_schema.shape).flatMap(([name, field]) => {
		const kind = kinds[name];
		if (kind === undefined) return [];
		return [{ name, kind, requirement: requirement_of(field) }];
	});
};

const required_env_names = Object.entries(pipeline_env_schema.shape)
	.filter(([, field]) => !field.isOptional())
	.map(([name]) => name)
	.toSorted();

export type EnvConfigCheck = { ok: boolean; missing: string[] };

/**
 * Validate the orchestrator's env. Reports failing field NAMES only —
 * never values, never partial binding contents (`/health` is
 * unauthenticated). A non-object env falls back to every required name.
 */
export const validate_env = (env: unknown): EnvConfigCheck => {
	const parsed = pipeline_env_schema.safeParse(env);
	if (parsed.success) return { ok: true, missing: [] };
	const names = new Set<string>();
	for (const issue of parsed.error.issues) {
		const first = issue.path[0];
		if (typeof first === "string") names.add(first);
	}
	return { ok: false, missing: names.size > 0 ? [...names].toSorted() : [...required_env_names] };
};
