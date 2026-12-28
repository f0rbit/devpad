/**
 * @module pipelines/deps
 *
 * Production wiring for `RunDeps` (consumed by the run DO) and
 * `RoutesDeps` (consumed by the Hono routes) from the orchestrator
 * Worker's `PipelineEnv` bindings.
 *
 * Architecture:
 *
 * - `RoutesDeps` and `RunDeps` share the same D1, corpus backend, CF
 *   provider, pulse emitter, pulse summary client, and approval store.
 *   The factory builds the shared core once and returns both shapes.
 * - The CF API token comes through `env.CF_API_TOKEN.get()` (Secrets
 *   Store secret). The fetch happens lazily — the construction step
 *   captures the secret reference and the provider methods resolve it
 *   on the first call.
 * - Tests inject a fully synthesised env (`make_test_env`) so the same
 *   factory drives both production and the integration test.
 * - The `GITHUB` binding (vault's `GitHubVault` entrypoint, #155) is
 *   optional: when bound it surfaces as `RunDeps.dispatcher` for
 *   external-deploy CI-workflow dispatch; when absent external runs
 *   fail fast with the typed `dispatcher` error.
 * - Pulse observability (#158) is optional: `PULSE_PROJECT_ID` +
 *   `PULSE_INGEST_KEY` drive the `POST /e` emitter (no-op when unbound),
 *   `PULSE_READ_KEY` drives the `/events/:project_id` summary read-back
 *   (typed `not_configured` when unbound). Secrets resolve lazily per
 *   invocation like `CF_API_TOKEN`.
 *
 * The structure mirrors the in-memory test harness in
 * `__tests__/integration/helpers.ts` — production swaps in-memory
 * providers for live ones; every dep type stays identical.
 */

import { parse_operator_ids } from "@devpad/core/services/pipelines";
import type { BundleProvider, Dispatcher, RunDeps } from "@devpad/core/services/pipelines";
import type { CloudflareProvider, VersionBinding } from "@devpad/pipeline-fakes";
import type { SecretsStoreSecret } from "@cloudflare/workers-types";
import { createD1Database } from "@devpad/schema/database/d1";
import type { Backend } from "@f0rbit/corpus";
import { err, ok } from "@f0rbit/corpus";
import { create_cloudflare_backend } from "@f0rbit/corpus/cloudflare";
import { authenticate_request, type AuthIdentity, type SessionVerifier } from "./auth";
import type { PipelineEnv } from "./bindings";
import { corpus_r2 } from "./corpus-r2";
import { make_workers_router } from "./do-router";
import { make_d1_approval_store } from "./providers/approval-store";
import { make_cf_api_provider } from "./providers/cf-api-provider";
import {
	make_corpus_bundle_provider,
	make_corpus_lineage_provider,
	make_corpus_manifest_provider,
	make_corpus_template_resolver,
} from "./providers/corpus-providers";
import { make_github_oidc_verifier, type OidcVerifier } from "./providers/oidc-verifier";
import { make_pulse_emitter, make_pulse_summary_client } from "./providers/pulse";
import { make_session_signer, type SessionSigner } from "./providers/session-signer";
import { make_vault_dispatcher } from "./providers/vault-dispatcher";
import type { AuthGate, OidcDeps, PulseEmitterLite, RoutesDeps } from "./routes";

/**
 * Wraps `env.CF_API_TOKEN.get()` so the provider can pull the secret on
 * first use. Cached after the first read — the token doesn't rotate
 * within a single Worker invocation. Throws lazily if `CF_API_TOKEN`
 * isn't bound — read-only routes that never hit the CF API stay
 * functional even before the secret is provisioned.
 */
const wrap_cf_token = (env: PipelineEnv): { get(): Promise<string> } => {
	let cached: string | null = null;
	return {
		async get(): Promise<string> {
			if (cached !== null) return cached;
			if (env.CF_API_TOKEN === undefined) {
				throw new Error("CF_API_TOKEN is not bound on this Worker; cannot make Cloudflare API calls");
			}
			const value = await env.CF_API_TOKEN.get();
			cached = value;
			return value;
		},
	};
};

const make_lazy_cf_provider = (env: PipelineEnv): CloudflareProvider => {
	const token = wrap_cf_token(env);
	let resolved: CloudflareProvider | null = null;
	const get_provider = async (): Promise<CloudflareProvider> => {
		if (resolved !== null) return resolved;
		if (!env.CF_ACCOUNT_ID) {
			throw new Error("CF_ACCOUNT_ID is not bound on this Worker; cannot make Cloudflare API calls");
		}
		const api_token = await token.get();
		resolved = make_cf_api_provider({ account_id: env.CF_ACCOUNT_ID, api_token });
		return resolved;
	};
	return {
		versions: {
			upload: async (input) => (await get_provider()).versions.upload(input),
			list: async (script_name) => (await get_provider()).versions.list(script_name),
			get: async (script_name, version_id) => (await get_provider()).versions.get(script_name, version_id),
		},
		deployments: {
			create: async (input) => (await get_provider()).deployments.create(input),
			list: async (script_name) => (await get_provider()).deployments.list(script_name),
		},
		workers: {
			get: async (script_name) => (await get_provider()).workers.get(script_name),
		},
		async assert_version_key_header_routed(input) {
			return (await get_provider()).assert_version_key_header_routed(input);
		},
	};
};

/**
 * Default bindings the orchestrator stamps onto every uploaded worker
 * version. Mirrors the wrangler.jsonc the scaffolder generates: a
 * service binding to the vault Worker, a service binding to the pulse
 * Worker, and `nodejs_compat`. The caller-identity `CALLER_*` trio is
 * added downstream by `deploy_stage`.
 *
 * Phase 12/13.C: platform services (vault, pulse) collapsed to singletons —
 * one Worker each, regardless of which environment is calling. Renamed
 * `vault-production` → `vault` and `pulse-api-production` → `pulse-api`
 * in Phase 13.C. Stage scoping moved from "which vault/pulse you talk
 * to" into `caller.environment` on the RPC identity arg (Phase 7) and
 * on pulse event tags. The demo Worker's own `staging`/`production`
 * split stays — it's only the upstream platform bindings that are
 * singletons.
 *
 * #160: this is NOT the complete binding set for a promotion. Cloudflare
 * treats `metadata.bindings` as the full set, so `deploy_stage` reads
 * the bindings live on the target script and overlays this platform
 * list on top (name-replace, no duplicates) — see `merge_bindings` in
 * `@devpad/core/services/pipelines/bindings`. Packages with their own
 * D1/R2/Queue/AI infra must declare it in their alchemy `infra.ts`;
 * the orchestrator preserves whatever is live, and
 * `deploy_mode: "external"` is the preferred shape for packages that
 * provision NEW bindings between deploys (#159).
 */
const default_bindings_for = (_input: {
	package_name: string;
	environment: "staging" | "production";
}): VersionBinding[] => {
	// vault's `AnthropicVault` is exported as the module default —
	// service bindings that target the default export must NOT specify
	// an `entrypoint`. (Setting `entrypoint: "AnthropicVault"` triggers
	// `entrypoint name not found in this worker` at runtime because CF
	// only looks up *named* exports for `entrypoint`.)
	return [
		{ type: "service", name: "ANTHROPIC", service: "vault" },
		{ type: "service", name: "PULSE", service: "pulse-api" },
	];
};

/**
 * `make_corpus_bundle_provider` is the directory-aware factory — the
 * `BundlePayload` discriminated union it emits covers BOTH single-file and
 * directory-bundle manifests, so one factory satisfies `BundleProvider` for
 * every package shape (legacy `anthropic-*` Workers AND Astro/Remix bundles).
 */
const make_bundle_provider = (backend: Backend): BundleProvider =>
	make_corpus_bundle_provider(backend, {
		bindings_for: default_bindings_for,
		compatibility_flags: ["nodejs_compat"],
	});

/**
 * Lazily resolve a Secrets Store secret binding. `undefined` when the
 * binding isn't present on this Worker — the callers use that to signal
 * "unconfigured" (pulse emitter no-ops, summary client returns typed
 * `not_configured`). Never throws at construction.
 */
const make_lazy_secret = (
	env: PipelineEnv,
	key: "PULSE_INGEST_KEY" | "PULSE_READ_KEY",
): { get(): Promise<string> } | undefined => {
	const secret: SecretsStoreSecret | undefined = env[key];
	return secret === undefined ? undefined : { get: () => secret.get() };
};

/**
 * Shared core providers used by both the routes layer and the DO. Built
 * once per Worker invocation so the pulse emitter / approval store /
 * corpus backend instances are reused across requests.
 */
const build_core = (env: PipelineEnv) => {
	const db = createD1Database(env.DB);
	// corpus's local R2Bucket type uses `put: Promise<void>` while the
	// workers-types R2Bucket returns `Promise<R2Object | null>` — bridged by
	// a typed adapter (corpus discards the return value), not a cast.
	const backend: Backend = create_cloudflare_backend({ d1: env.DB, r2: corpus_r2(env.CORPUS_BUCKET) });
	const cf = make_lazy_cf_provider(env);
	// #158: optional pulse observability — unbound config degrades to a
	// no-op emitter + `not_configured` summary client (analysis gates
	// keep their documented fail-open behaviour).
	const pulse = make_pulse_emitter(env.PULSE, {
		project_id: env.PULSE_PROJECT_ID,
		ingest_key: make_lazy_secret(env, "PULSE_INGEST_KEY"),
	});
	const pulse_summary = make_pulse_summary_client(env.PULSE, {
		project_id: env.PULSE_PROJECT_ID,
		read_key: make_lazy_secret(env, "PULSE_READ_KEY"),
	});
	const approvals = make_d1_approval_store(db);
	const manifests = make_corpus_manifest_provider(backend);
	const bundles = make_bundle_provider(backend);
	const operators = parse_operator_ids(env.PIPELINES_OPERATOR_IDS);
	return { db, operators, backend, cf, pulse, pulse_summary, approvals, manifests, bundles };
};

/**
 * Wire the optional {@link Dispatcher} from the `GITHUB` service
 * binding (vault's `GitHubVault` entrypoint). Unbound → `undefined` —
 * external runs then keep failing fast with the existing typed
 * `external packages require a dispatcher` error instead of crashing
 * the whole orchestrator for packages that never dispatch.
 */
const make_vault_dispatcher_from_env = (env: PipelineEnv): Dispatcher | undefined =>
	env.GITHUB === undefined ? undefined : make_vault_dispatcher(env.GITHUB);

/**
 * Build the `RunDeps` injected into the run Durable Object. The DO
 * touches D1 (run rows, stage events, approvals), the CF API
 * (deployments + versions), pulse (gate-pending notifications), and
 * the approval store via the manual-gate evaluator.
 */
export const build_run_deps_from_env = (env: PipelineEnv): RunDeps => {
	const core = build_core(env);
	return {
		db: core.db,
		operators: core.operators,
		cf: core.cf,
		bundles: core.bundles,
		pulse: core.pulse,
		approvals: core.approvals,
		pulse_summary: core.pulse_summary,
		dispatcher: make_vault_dispatcher_from_env(env),
	};
};

/**
 * Build the `RoutesDeps` injected into the Hono app. The routes read D1
 * + corpus, dispatch into the DO, and accept artifact uploads on the
 * write-side (`POST /artifacts/*`). `cf` and `approvals` are not on
 * this shape (they're consumed by the DO via its own `RunDeps`).
 *
 * Phase 15: The session signer (15.A) doubles as the `SessionVerifier`
 * consumed by `authenticate_request`. A single `make_session_signer(env)`
 * instance is shared between the OIDC exchange route (which signs new
 * tokens) and the auth middleware (which verifies them) so the
 * Secrets-Store-cached key bytes are reused. Tests may override
 * `verify_session` to inject an in-memory fake.
 */
export const build_routes_deps_from_env = (env: PipelineEnv, verify_session?: SessionVerifier): RoutesDeps => {
	const core = build_core(env);
	const signer: SessionSigner = make_session_signer(env);
	const session_verifier_from_signer: SessionVerifier = {
		verify: async (token) => {
			const result = await signer.verify(token);
			if (!result.ok) return err({ code: "invalid_session", message: result.error.reason });
			return ok(result.value);
		},
	};
	const verifier = verify_session ?? session_verifier_from_signer;
	const auth: AuthGate<AuthIdentity> = {
		check: (request) => authenticate_request(env, request, { verify_session: verifier }),
	};
	const pulse_lite: PulseEmitterLite = core.pulse;
	const verifier_oidc: OidcVerifier = make_github_oidc_verifier({
		expected_audience: env.OIDC_EXPECTED_AUDIENCE ?? "",
	});
	const oidc_deps: OidcDeps = {
		verify_oidc: (jwt) => verifier_oidc.verify(jwt),
		sign_session: (claims) => signer.sign(claims),
		verify_session: (token) => signer.verify(token),
	};
	return {
		db: core.db,
		operators: core.operators,
		do_router: make_workers_router(env.PIPELINE_RUNS),
		manifests: core.manifests,
		templates: make_corpus_template_resolver(core.backend, core.manifests),
		lineage: make_corpus_lineage_provider(core.backend),
		backend: core.backend,
		auth,
		pulse: pulse_lite,
		oidc: oidc_deps,
		// Task 3.5: vault's CloudflareVault entrypoint backs
		// `GET /ops/exceptions`. Optional — unbound → 503 `vault_unbound`.
		ops: { vault: env.CLOUDFLARE },
	};
};

/**
 * Wire the OIDC exchange dependencies in isolation. Used by `build_routes_deps_from_env`
 * implicitly; also re-exported for tests or alternate wirings that want
 * to swap one piece independently. Lazily resolves the signing key from
 * Secrets Store on first sign; the JWKS verifier caches the remote set
 * at module scope (see `oidc-verifier.ts`).
 *
 * When `OIDC_EXPECTED_AUDIENCE` is unbound we still construct a
 * verifier, but with `expected_audience: ""` which will guarantee
 * `aud`-claim rejection. The route layer surfaces this via the standard
 * `invalid_oidc_token` mapping.
 */
export const build_oidc_deps_from_env = (env: PipelineEnv): OidcDeps => {
	const verifier: OidcVerifier = make_github_oidc_verifier({ expected_audience: env.OIDC_EXPECTED_AUDIENCE ?? "" });
	const signer: SessionSigner = make_session_signer(env);
	return {
		verify_oidc: (jwt) => verifier.verify(jwt),
		sign_session: (claims) => signer.sign(claims),
		verify_session: (token) => signer.verify(token),
	};
};
