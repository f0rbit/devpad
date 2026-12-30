/**
 * Integration test setup with global shared server
 * Uses bun's preload feature for single server instance across all tests
 */

import { afterAll, beforeAll } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { generateKeyPairSync } from "node:crypto";
import { ApiClient } from "@devpad/api";
import {
	InMemoryGitHubAppProvider,
	in_memory_state,
	type InMemoryGitHubAppState,
} from "@devpad/core/services/github/app-provider";
import { z } from "zod";
import { dev_session_introspector } from "../../packages/worker/src/lib/session-introspector.js";
import {
	in_memory_media_oauth,
	type MediaOAuthPlatform,
	type MediaOAuthUser,
} from "../../packages/worker/src/routes/v1/media/oauth-provider.js";
import { github_rest_fake } from "../e2e/fixtures/media-github";
import { controlled_github_app_provider, github_app_fake_response } from "../shared/github-app-fake";
import { port_conflict, resolve_ports } from "../shared/ports";
import {
	bun_file_test_db,
	d1_test_db,
	integration_target,
	type IntegrationTarget,
	set_test_db,
	type TestDb,
} from "../shared/test-db";
import { createTestUser, DEBUG_LOGGING, log, TEST_USER_ID, waitForServer } from "../shared/test-utils";

const PORTS = resolve_ports();
const SERVER_PORT = PORTS.api;
const SERVER_ORIGIN = `http://localhost:${String(SERVER_PORT)}`;
export const TEST_BASE_URL = `${SERVER_ORIGIN}/api/v1`;
export { TEST_USER_ID, DEBUG_LOGGING };

// ─── Pipelines upstream stub (issue #156 proxy tests) ──────────────
//
// The worker's AppConfig (including `PIPELINES_API_BASE`) is snapshotted
// ONCE when the shared server starts, so the env values must be set at
// module scope here — before ANY test file's beforeAll can trigger
// `performSetup` — and the stub must live for the whole process. The stub
// records received requests; `pipelines-proxy.test.ts` asserts on them.

/**
 * The workerd target's hook-queue batch timeout (wrangler.toml batches for
 * up to 30s; the suite flushes immediately). Hook-delivery assertions derive
 * their deadline from it: the batch timeout plus a drain margin for the
 * consumer working through messages queued by earlier suites. It drains
 * ~100 messages/s; the slow CI run that exposed this had ~1,250 queued (about
 * 12s), of which 4/5 were `not_found` retries that are now acked terminally,
 * leaving ~2.5s of worst-case backlog — the 10s margin is ~4x that.
 */
export const HOOK_QUEUE_BATCH_TIMEOUT_S = 0;
const HOOK_DELIVERY_DRAIN_MARGIN_MS = 10_000;
export const HOOK_DELIVERY_DEADLINE_MS = HOOK_QUEUE_BATCH_TIMEOUT_S * 1000 + HOOK_DELIVERY_DRAIN_MARGIN_MS;

export const PIPELINES_STUB_PORT = PORTS.stub;
export const PIPELINES_STUB_TOKEN = "test-pipelines-token";

// Module scope: runs at import time, before any beforeAll in any file.
// Unconditional: a developer .env may carry real orchestrator values that tests must never hit.
process.env.PIPELINES_API_BASE = `http://127.0.0.1:${String(PIPELINES_STUB_PORT)}`;
process.env.PIPELINES_TOKEN = PIPELINES_STUB_TOKEN;
process.env.PIPELINES_OPERATOR_IDS = TEST_USER_ID;

// ─── Media OAuth fake (task 1.4) ─────────────────────────────────
//
// Both targets resolve the same platform users: the bun target injects the
// in-memory provider through `createBunApp({ media_oauth })`; the workerd
// target runs the real HTTP provider against `workerd_outbound`'s fake
// token/user endpoints below. Module scope for the same snapshot reason as
// the pipelines env above; unconditional so a developer .env's real OAuth
// app ids are never used by tests.
export const MEDIA_OAUTH_FAKE_USERS: Record<MediaOAuthPlatform, MediaOAuthUser> = {
	github: { id: "4242", username: "fake-gh" },
	reddit: { id: "reddit-fake-1", username: "fake-reddit" },
	twitter: { id: "twitter-fake-1", username: "fake-twitter" },
};
/** The code every fake rejects at the token exchange. */
export const MEDIA_OAUTH_FAILING_CODE = "fail";
/** The state-signing HKDF input on both targets, so tests can mint expired/foreign states. */
export const MEDIA_OAUTH_TEST_ENCRYPTION_KEY = "integration-test-encryption-key";
const MEDIA_OAUTH_TEST_SECRETS = {
	ENCRYPTION_KEY: MEDIA_OAUTH_TEST_ENCRYPTION_KEY,
	GITHUB_CLIENT_ID: "test-github-client-id",
	GITHUB_CLIENT_SECRET: "test-github-client-secret",
	REDDIT_CLIENT_ID: "test-reddit-client-id",
	REDDIT_CLIENT_SECRET: "test-reddit-client-secret",
	TWITTER_CLIENT_ID: "test-twitter-client-id",
	TWITTER_CLIENT_SECRET: "test-twitter-client-secret",
};
for (const [name, value] of Object.entries(MEDIA_OAUTH_TEST_SECRETS)) process.env[name] = value;
const media_oauth_fake = in_memory_media_oauth(MEDIA_OAUTH_FAKE_USERS);

// ─── GitHub App fake (task 1.5) ─────────────────────────────────────
//
// The bun target injects the in-memory provider wrapped in the SHARED test
// control surface (`tests/shared/github-app-fake.ts`); the workerd target
// runs the real HTTP provider, whose calls land in `workerd_outbound` —
// `github_app_fake_response` answers them from THIS state. Both record call
// counts and honour failure injection through the same surface, so a test
// file's fixtures AND assertions behave identically on both targets.
// The App private key must be a REAL PKCS#8 PEM: the HTTP provider signs
// App JWTs with it (the fake does not verify them, but `app_jwt` still
// refuses to mint from a non-PEM string).
const github_app_state: InMemoryGitHubAppState = in_memory_state();
export const github_app_provider = controlled_github_app_provider(
	new InMemoryGitHubAppProvider({ state: github_app_state }),
);
export const getGithubAppState = (): InMemoryGitHubAppState => github_app_state;

const { privateKey: github_app_private_key } = generateKeyPairSync("rsa", {
	modulusLength: 2048,
	privateKeyEncoding: { type: "pkcs8", format: "pem" },
	publicKeyEncoding: { type: "spki", format: "pem" },
});
process.env.GITHUB_APP_PRIVATE_KEY = github_app_private_key;

export type PipelinesUpstreamCall = {
	method: string;
	path: string;
	authorization: string;
	actor: string;
	actor_channel: string;
	body: string;
};

const pipelinesUpstreamCalls: PipelinesUpstreamCall[] = [];

export const getPipelinesUpstreamCalls = (): PipelinesUpstreamCall[] => pipelinesUpstreamCalls;
export const resetPipelinesUpstreamCalls = (): void => {
	pipelinesUpstreamCalls.length = 0;
};

const pipelines_stub_json = (value: unknown, status = 200): Response =>
	new Response(JSON.stringify({ ok: true, value }), { status, headers: { "content-type": "application/json" } });
export const pipelinesStubJson = pipelines_stub_json;

/* ─── Path-aware stub values ─────────────────────────────────────── */

/**
 * Schema-valid stand-ins for the orchestrator's wire DTOs
 * (`@devpad/schema/pipelines`) — the proxy now parses upstream bodies
 * per route (verification-hardening 2.2), so the stub must return
 * realistic shapes instead of a generic `{ recorded }` for the parsed
 * routes.
 */
const STUB_TIMESTAMP = "2026-01-01T00:00:00.000Z";

export const pipelines_stub_run = (): Record<string, unknown> => ({
	id: "pipeline-run_stub",
	package_id: "pipeline-package_stub",
	version_set_id: "vs_stub",
	commit_sha: null,
	shape: "gradual",
	kind: "deploy",
	status: "queued",
	current_stage: null,
	resolved_rollout: { type: "atomic" },
	resolved_gates: {},
	forced_atomic_reason: null,
	started_at: null,
	finished_at: null,
	error: null,
	created_at: STUB_TIMESTAMP,
	updated_at: STUB_TIMESTAMP,
	deleted: false,
	created_by: "user",
	modified_by: "user",
	protected: false,
});

const pipelines_stub_grant = (): Record<string, unknown> => ({
	id: "pipeline-grant_stub",
	package_id: "pipeline-package_stub",
	stage_name: "production",
	scope: "anthropic:messages",
	granted_by: null,
	granted_at: null,
	auto_approved: false,
	created_at: STUB_TIMESTAMP,
	updated_at: STUB_TIMESTAMP,
	deleted: false,
	created_by: "user",
	modified_by: "user",
	protected: false,
});

const pipelines_stub_package = (): Record<string, unknown> => ({
	id: "pipeline-package_stub",
	owner_id: "user_stub",
	name: "stub",
	repo_url: null,
	default_template_ref: null,
	script_name_overrides: null,
	project_id: null,
	deploy_mode: "orchestrated",
	external_target: null,
	created_at: STUB_TIMESTAMP,
	updated_at: STUB_TIMESTAMP,
	deleted: false,
	created_by: "user",
	modified_by: "user",
	protected: false,
});

const pipelines_stub_analysis_template = (): Record<string, unknown> => ({
	id: "pipeline-analysis-template_stub",
	owner_id: "user_stub",
	name: "stub",
	query_dsl: {},
	threshold_dsl: "errors > 0",
	window_ms: 600_000,
	created_at: STUB_TIMESTAMP,
	updated_at: STUB_TIMESTAMP,
	deleted: false,
	created_by: "user",
	modified_by: "user",
	protected: false,
});

const pipelines_stub_oidc_trust = (): Record<string, unknown> => ({
	id: "pipeline-oidc-trust_stub",
	owner_id: "user_stub",
	provider: "github",
	github_owner: "stub-owner",
	repo_pattern: "*",
	allowed_refs: [],
	allowed_environments: ["production"],
	expected_audience: "https://pipelines.example",
	allowed_actions: ["runs:start"],
	session_ttl_seconds: 900,
	last_used_at: null,
	repository_id: null,
	repository_owner_id: null,
	created_at: STUB_TIMESTAMP,
	updated_at: STUB_TIMESTAMP,
	deleted: false,
	created_by: "user",
	modified_by: "user",
	protected: false,
});

const stub_value_for = (method: string, pathname: string): unknown => {
	if (pathname.endsWith("/dispatches"))
		return { run_id: "pipeline-run_stub", run_status: "deploying", commit_sha: null, dispatches: [] };
	if (/\/runs\/[^/]+$/.test(pathname)) return pipelines_stub_run();
	// POST /runs value = the run-start shape (`run_id` + `status` + the
	// orchestrator's internal plan/advance echo, which
	// `pipeline_run_start_wire` deliberately strips).
	if (pathname === "/runs")
		return method === "POST" ? { run_id: "pipeline-run_stub", status: "queued", plan: {}, advance: {} } : [];
	if (/\/runs\/[^/]+\/events$/.test(pathname))
		return method === "POST" ? { event_id: "pipeline-stage-event_stub", duplicated: false, tick: "applied" } : [];
	if (pathname === "/grants") return [];
	if (/\/grants\/[^/]+\/approve$/.test(pathname)) return pipelines_stub_grant();
	if (/\/grants\/[^/]+\/deny$/.test(pathname)) return { success: true };
	if (pathname === "/packages")
		return method === "GET" ? [] : method === "DELETE" ? { deleted: true } : pipelines_stub_package();
	if (/^\/packages(\/|$)/.test(pathname)) return method === "DELETE" ? { deleted: true } : pipelines_stub_package();
	if (/^\/analysis-templates(\/|$)/.test(pathname))
		return method === "DELETE"
			? { deleted: true }
			: method === "GET" && !pathname.includes("/analysis-templates/")
				? [pipelines_stub_analysis_template()]
				: pipelines_stub_analysis_template();
	if (/^\/oidc-trust(\/|$)/.test(pathname))
		return method === "DELETE"
			? { deleted: true }
			: method === "GET" && !pathname.includes("/oidc-trust/")
				? [pipelines_stub_oidc_trust()]
				: pipelines_stub_oidc_trust();
	return { recorded: method };
};

/**
 * Test-only override: when set, its response wins for the requests it
 * answers (return `null` to fall through to the path-aware defaults).
 */
export type PipelinesStubResponder = (context: {
	method: string;
	pathname: string;
	url: URL;
	request: Request;
}) => Response | null;

let pipelines_stub_responder: PipelinesStubResponder | null = null;

export const setPipelinesStubResponder = (responder: PipelinesStubResponder | null): void => {
	pipelines_stub_responder = responder;
};

const handlePipelinesStubFetch = async (request: Request): Promise<Response> => {
	const url = new URL(request.url);
	const body = await request.text();
	pipelinesUpstreamCalls.push({
		method: request.method,
		path: url.pathname,
		authorization: request.headers.get("authorization") ?? "",
		actor: request.headers.get("x-devpad-actor") ?? "",
		actor_channel: request.headers.get("x-devpad-actor-channel") ?? "",
		body,
	});
	const override = pipelines_stub_responder?.({
		method: request.method,
		pathname: url.pathname,
		url,
		request,
	});
	if (override !== null && override !== undefined) return override;
	return pipelines_stub_json(stub_value_for(request.method, url.pathname));
};

let pipelinesStubServer: ReturnType<typeof Bun.serve> | null = null;

// Global shared server state
let honoServer: ReturnType<typeof Bun.serve> | null = null;
let workerd_server: { dispose: () => Promise<void> } | null = null;
let test_db: TestDb | null = null;
let testApiKey: string | null = null;
let testClient: ApiClient | null = null;
let setupPromise: Promise<void> | null = null;
let isSetupComplete = false;

/**
 * Perform the actual setup logic
 */
async function performSetup(): Promise<void> {
	if (isSetupComplete) return;

	const target = integration_target();
	if (!target.ok) throw new Error(target.error);
	log(`🌍 Starting integration test setup (target: ${target.value})...`);

	process.env.NODE_ENV = "test";
	// The bun target's OAuth redirect base otherwise defaults to the dev server's port.
	process.env.API_URL = SERVER_ORIGIN;

	for (const port of [SERVER_PORT, PIPELINES_STUB_PORT]) {
		const conflict = port_conflict(port);
		if (conflict !== null) throw new Error(conflict);
	}

	pipelinesStubServer = Bun.serve({ port: PIPELINES_STUB_PORT, fetch: handlePipelinesStubFetch });

	test_db = await start_server(target.value);
	set_test_db(test_db);
	await waitForServer(`${SERVER_ORIGIN}/health`);
	log("Server started and ready");

	// Create test user and API key
	testApiKey = await createTestUser();
	log("✅ Test user and API key created");

	// Create shared test client
	testClient = new ApiClient({
		base_url: TEST_BASE_URL,
		api_key: testApiKey,
	});

	isSetupComplete = true;
	log("🌍 Integration test setup completed - server ready for all tests");
}

/**
 * Ensure setup is complete (lazy initialization)
 */
async function ensureSetup(): Promise<void> {
	if (setupPromise) return setupPromise;

	setupPromise = performSetup();
	return setupPromise;
}

/**
 * Get the shared API client instance - lazily initializes if needed
 */
export async function getSharedApiClient(): Promise<ApiClient> {
	await ensureSetup();
	if (testClient === null) throw new Error("integration setup finished without a client");
	return testClient;
}

// Generous timeout: the workerd target migrates a fresh local D1 and runs
// wrangler's bundle pass before the first request (~4-5s unloaded, longer
// under load — bun's default hook timeout of 5s is not enough).
const SETUP_TIMEOUT_MS = 120_000;

/**
 * Wait for a setup that is still in flight (e.g. the first `beforeAll` hit its
 * timeout while wrangler was still migrating) so the resources it goes on to
 * create are disposed by `performCleanup` instead of leaking.
 */
const settle_setup = async (): Promise<void> => {
	const pending = setupPromise;
	if (pending === null) return;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const expiry = new Promise<"expired">((resolve) => {
		timer = setTimeout(() => {
			resolve("expired");
		}, SETUP_TIMEOUT_MS);
	});
	// A rejected setup was already reported through `beforeAll`; here only its settling matters.
	const outcome = await Promise.race([
		pending.then(
			() => "settled",
			() => "settled",
		),
		expiry,
	]);
	clearTimeout(timer);
	if (outcome === "expired") log("⚠️ Integration setup did not settle before cleanup — its resources may leak");
};

/**
 * Perform cleanup of server and database. Disposes whatever is held, even
 * when setup failed part-way (a started stub, a booted workerd, a TestDb).
 */
export async function performCleanup(): Promise<void> {
	await settle_setup();
	const held = honoServer !== null || workerd_server !== null || pipelinesStubServer !== null || test_db !== null;
	if (!isSetupComplete && !held) return; // Nothing to clean up
	isSetupComplete = false;

	log("🌍 Starting integration test cleanup...");

	if (honoServer) {
		await honoServer.stop();
		honoServer = null;
		log("✅ Hono server stopped");
	}

	if (workerd_server) {
		await workerd_server.dispose();
		workerd_server = null;
		log("✅ workerd stopped");
	}

	// Stop pipelines upstream stub
	if (pipelinesStubServer) {
		await pipelinesStubServer.stop();
		pipelinesStubServer = null;
	}

	if (test_db) {
		test_db.dispose();
		test_db = null;
	}
	set_test_db(null);
	log("✅ Test database cleaned up");

	// Reset global state
	testApiKey = null;
	testClient = null;
	setupPromise = null;

	log("🌍 Integration test cleanup completed");
}

/**
 * Global setup - runs once before all test files (when running `make integration`)
 */
beforeAll(async () => {
	log("🌍 Global beforeAll detected - using shared server setup");
	// Just ensure setup is done, lazy initialization will handle it
	await ensureSetup();
}, SETUP_TIMEOUT_MS);

/**
 * Global teardown - runs once after all test files complete (when running `make integration`)
 */
afterAll(async () => {
	log("🌍 Global afterAll detected - cleaning up shared server");
	await performCleanup();
});

/**
 * Handle process exit gracefully - ensures server cleanup on any exit
 */
const cleanup = async () => {
	await performCleanup();
};

// Process-event handlers can't await — hand the promise a rejection handler
// that logs, so a failed cleanup is visible rather than dropped.
const run_cleanup = (): void => {
	cleanup().catch((error: unknown) => {
		log(`cleanup failed: ${String(error)}`);
	});
};

process.on("exit", run_cleanup);
process.on("SIGINT", run_cleanup);
process.on("SIGTERM", run_cleanup);
process.on("uncaughtException", run_cleanup);
process.on("unhandledRejection", run_cleanup);

const start_server = (target: IntegrationTarget): Promise<TestDb> =>
	target === "workerd" ? start_workerd_server() : startHonoServer();

async function startHonoServer(): Promise<TestDb> {
	log("Starting shared Hono server in-process...");

	const databaseFile = path.join(process.cwd(), "database", "test.db");
	process.env.DATABASE_URL = `sqlite://${databaseFile}`;
	process.env.DATABASE_FILE = databaseFile;
	fs.mkdirSync(path.dirname(databaseFile), { recursive: true });
	if (fs.existsSync(databaseFile)) fs.unlinkSync(databaseFile);

	const { createBunApp, migrateBunDb } = await import("../../packages/worker/src/dev.js");

	migrateBunDb({ database_file: databaseFile, migration_paths: ["./packages/schema/src/database/drizzle"] });
	const { fetch } = createBunApp({
		database_file: databaseFile,
		media_oauth: media_oauth_fake,
		github_fetch: github_rest_fake.fetch,
		// devpad-inbox (task 1.5) — the in-memory GitHub App provider behind
		// `c.get("github_app_provider")` for the connect/claim/management routes.
		github_app_provider,
	});

	honoServer = Bun.serve({ port: SERVER_PORT, fetch });
	return bun_file_test_db(databaseFile);
}

/* ─── workerd target (verification-hardening 4.2) ────────────────── */

/**
 * Harness-owned pulse origin: request telemetry from the built Worker
 * (`POST /e`) is answered 204 like pulse's ingest. Every other pulse call (the
 * read proxy) gets 503, which the proxy maps to `pulse_unreachable` 503 — the
 * same status the bun target's unconfigured pulse answers.
 */
const WORKERD_PULSE_ORIGIN = "http://pulse.integration.invalid";
const PIPELINES_STUB_ORIGIN = `http://127.0.0.1:${String(PIPELINES_STUB_PORT)}`;

const MEDIA_OAUTH_TOKEN_URLS: Partial<Record<string, MediaOAuthPlatform>> = {
	"https://github.com/login/oauth/access_token": "github",
	"https://www.reddit.com/api/v1/access_token": "reddit",
	"https://api.twitter.com/2/oauth2/token": "twitter",
};

/** The platforms' user endpoints, in their real wire shapes (the HTTP provider Zod-parses them). */
const MEDIA_OAUTH_USER_BODIES: Partial<Record<string, unknown>> = {
	"https://api.github.com/user": {
		id: Number(MEDIA_OAUTH_FAKE_USERS.github.id),
		login: MEDIA_OAUTH_FAKE_USERS.github.username,
	},
	"https://oauth.reddit.com/api/v1/me": {
		id: MEDIA_OAUTH_FAKE_USERS.reddit.id,
		name: MEDIA_OAUTH_FAKE_USERS.reddit.username,
	},
	"https://api.twitter.com/2/users/me": {
		data: { id: MEDIA_OAUTH_FAKE_USERS.twitter.id, username: MEDIA_OAUTH_FAKE_USERS.twitter.username },
	},
};

const fake_media_oauth_token = async (request: Request, platform: MediaOAuthPlatform): Promise<Response> => {
	const code = new URLSearchParams(await request.text()).get("code");
	if (code === MEDIA_OAUTH_FAILING_CODE) return Response.json({ error: "bad_verification_code" }, { status: 400 });
	return Response.json({ access_token: `fake-${platform}-token`, token_type: "bearer", scope: "fake" });
};

const workerd_outbound = async (request: Request): Promise<Response> => {
	const url = new URL(request.url);
	const endpoint = `${url.origin}${url.pathname}`;
	// devpad-inbox (task 1.5) — the GitHub App surface first: the claim's
	// user-token calls (`Bearer ghu_*`) and the App endpoints never belong to
	// the media OAuth fake or the media GitHub REST fake below. The fake
	// returns null for anything else, so the media flows fall through.
	const app_fake = await github_app_fake_response(github_app_state, request);
	if (app_fake !== null) return app_fake;
	const token_platform = MEDIA_OAUTH_TOKEN_URLS[endpoint];
	if (token_platform !== undefined && request.method === "POST") return fake_media_oauth_token(request, token_platform);
	// Media sync for tokens a test registered with the GitHub REST fake (before the OAuth `/user` stub).
	const github = github_rest_fake.handle(request);
	if (github !== null) return github;
	const user_body = MEDIA_OAUTH_USER_BODIES[endpoint];
	if (user_body !== undefined) return Response.json(user_body);
	const origin = url.origin;
	// The pipelines stub stays a real Bun.serve: forward over the network.
	if (origin === PIPELINES_STUB_ORIGIN) return fetch(request);
	if (origin === WORKERD_PULSE_ORIGIN) {
		if (request.method === "POST" && new URL(request.url).pathname === "/e") return new Response(null, { status: 204 });
		return Response.json({ error: "pulse reads are unavailable in the integration harness" }, { status: 503 });
	}
	return Response.json({ error: "outbound fetch blocked by the integration harness" }, { status: 503 });
};

const introspect_input = z.object({ token: z.string() });

/** The built Worker's PIPELINES_SESSIONS RPC lands here — the same in-memory introspector the bun target injects. */
const bridge_introspect = async (input: unknown): Promise<unknown> => {
	const parsed = introspect_input.safeParse(input);
	if (!parsed.success) return { active: false, reason: "introspector_invalid_request" };
	return dev_session_introspector().introspect(parsed.data.token);
};

async function start_workerd_server(): Promise<TestDb> {
	log("Starting the built main Worker in workerd...");
	const { dispose_runtime_cache, start_workerd } = await import("../runtime/workerd");
	const handle = await start_workerd({
		worker: "main",
		port: SERVER_PORT,
		overrides: {
			// dev/test semantics, matching the bun target's `dev.ts` default
			// (permissive /health, dev check-principal allowlist).
			ENVIRONMENT: "development",
			API_URL: SERVER_ORIGIN,
			FRONTEND_URL: "http://localhost:4321",
			PULSE_API_BASE: WORKERD_PULSE_ORIGIN,
			PIPELINES_API_BASE: PIPELINES_STUB_ORIGIN,
			PIPELINES_TOKEN: PIPELINES_STUB_TOKEN,
			PIPELINES_OPERATOR_IDS: TEST_USER_ID,
			// devpad-inbox (task 1.2, AD-20) — the App webhook secret now lives
			// in the `github_app` config; the whole dev set keeps the inbound
			// webhook route (route reads `github_app.webhook_secret`) green.
			GITHUB_APP_ID: "dev-app",
			GITHUB_APP_SLUG: "devpad-dev",
			GITHUB_APP_CLIENT_ID: "dev-client-id",
			// A real PKCS#8 PEM (generated at module scope): the HTTP provider
			// the built Worker builds signs App JWTs with it; the fake answers
			// the App REST surface.
			GITHUB_APP_PRIVATE_KEY: process.env.GITHUB_APP_PRIVATE_KEY ?? "dev-not-a-real-key",
			GITHUB_APP_WEBHOOK_SECRET: "dev-github-webhook-secret",
			GITHUB_APP_CLIENT_SECRET: "dev-client-secret",
			...MEDIA_OAUTH_TEST_SECRETS,
		},
		outbound: workerd_outbound,
		session_introspector: bridge_introspect,
		// wrangler.toml batches the hook consumer for up to 30s; the suite
		// asserts deliveries within seconds (the bun target drains inline).
		queue_batch_timeout_s: HOOK_QUEUE_BATCH_TIMEOUT_S,
	});
	if (!handle.ok) throw new Error(`workerd harness failed to start: ${JSON.stringify(handle.error)}`);
	workerd_server = {
		dispose: async () => {
			await handle.value.dispose();
			await dispose_runtime_cache();
		},
	};
	return d1_test_db(handle.value.drizzle);
}
