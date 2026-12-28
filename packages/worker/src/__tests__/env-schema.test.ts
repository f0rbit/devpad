import { describe, expect, it } from "bun:test";
import { z } from "zod";
import type { Bindings } from "@devpad/schema/bindings";
import { check_project_allowlist, DEFAULT_MIRROR_CREATE_CAP, github_app_setting, validate_env } from "../env-schema.js";
import { createUnifiedWorker } from "../index.js";

const stub_handler = {
	fetch: async () => new Response(null, { status: 501 }),
};

const worker = createUnifiedWorker({ devpad: stub_handler, blog: stub_handler, media: stub_handler });

const noop_ctx: ExecutionContext = {
	waitUntil: () => {},
	passThroughOnException: () => {},
	props: {},
};

const health_request = () => new Request("http://localhost/health");

// These envs are fed to the real `worker.fetch`, which builds a real pulse
// client from `PULSE_API_BASE` + `PULSE_DEVPAD_INGEST_KEY` and flushes to it.
// Every host is therefore on the reserved `.invalid` TLD: with the production
// pulse host here, each run posted a 4-event burst to production pulse.
const production_env = {
	ENVIRONMENT: "production",
	API_URL: "https://devpad.test.invalid",
	FRONTEND_URL: "https://devpad.test.invalid",
	PULSE_API_BASE: "https://pulse.test.invalid",
	DEVPAD_PROJECT_ID: "project_devpad",
	PIPELINES_API_BASE: "https://pipelines.test.invalid",
	GITHUB_CLIENT_ID: "gh-id",
	GITHUB_CLIENT_SECRET: "gh-secret-value",
	JWT_SECRET: "jwt-secret-value",
	ENCRYPTION_KEY: "encryption-key-value",
	REDDIT_CLIENT_ID: "reddit-id",
	REDDIT_CLIENT_SECRET: "reddit-secret-value",
	TWITTER_CLIENT_ID: "twitter-id",
	TWITTER_CLIENT_SECRET: "twitter-secret-value",
	PULSE_INTERNAL_KEY: "pulse-internal-key-value",
	PULSE_DEVPAD_INGEST_KEY: "pulse-ingest-key-value",
	PIPELINES_TOKEN: "pipelines-token-value",
	PIPELINES_OPERATOR_IDS: "user_operator",
	DB: {},
	BLOG_CORPUS_BUCKET: {},
	MEDIA_CORPUS_BUCKET: {},
	DOCS_CORPUS_BUCKET: {},
	HOOKS_QUEUE: {},
	PIPELINES_SESSIONS: {},
};

const preview_env = {
	ENVIRONMENT: "preview",
	API_URL: "https://staging.devpad.test.invalid",
	FRONTEND_URL: "https://staging.devpad.test.invalid",
	PULSE_API_BASE: "https://pulse.test.invalid",
	DEVPAD_PROJECT_ID: "project_devpad",
	GITHUB_CLIENT_ID: "gh-id",
	GITHUB_CLIENT_SECRET: "gh-secret-value",
	JWT_SECRET: "jwt-secret-value",
	ENCRYPTION_KEY: "encryption-key-value",
	REDDIT_CLIENT_ID: "reddit-id",
	REDDIT_CLIENT_SECRET: "reddit-secret-value",
	TWITTER_CLIENT_ID: "twitter-id",
	TWITTER_CLIENT_SECRET: "twitter-secret-value",
	PULSE_INTERNAL_KEY: "pulse-internal-key-value",
	DB: {},
	BLOG_CORPUS_BUCKET: {},
	MEDIA_CORPUS_BUCKET: {},
	DOCS_CORPUS_BUCKET: {},
	HOOKS_QUEUE: {},
	PIPELINES_SESSIONS: {},
};

const { PIPELINES_TOKEN: _omitted_token, ...production_without_token } = production_env;
const { PIPELINES_SESSIONS: _omitted_sessions, ...production_without_sessions } = production_env;
const { PIPELINES_SESSIONS: _omitted_preview_sessions, ...preview_without_sessions } = preview_env;
const preview_with_token = {
	...preview_env,
	PIPELINES_TOKEN: "pipelines-token-value",
};

const github_app_env = {
	GITHUB_APP_ID: "9912",
	GITHUB_APP_SLUG: "devpad-app",
	GITHUB_APP_CLIENT_ID: "app-client-id-value",
	GITHUB_APP_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\nkey\n-----END PRIVATE KEY-----",
	GITHUB_APP_WEBHOOK_SECRET: "app-webhook-secret-value",
	GITHUB_APP_CLIENT_SECRET: "app-client-secret-value",
};

const production_env_with_app = { ...production_env, ...github_app_env };
const { GITHUB_APP_PRIVATE_KEY: _omitted_key, ...production_app_partial } = production_env_with_app;
const preview_with_app = { ...preview_env, ...github_app_env };
const { GITHUB_APP_PRIVATE_KEY: _omitted_preview_key, ...preview_app_partial } = preview_with_app;
const preview_with_valid_cap = {
	...preview_with_app,
	GITHUB_MIRROR_CREATES_PER_REPO_HOUR: "50",
};
const preview_with_bad_cap = {
	...preview_with_app,
	GITHUB_MIRROR_CREATES_PER_REPO_HOUR: "0",
};

// The `{}` binding fakes above aren't structurally assignable to the real
// D1Database/R2Bucket/Queue interfaces -- the sanctioned test fixture cast.
const fetch_health = (env: Record<string, unknown>) => worker.fetch(health_request(), env as Bindings, noop_ctx);

describe("validate_env", () => {
	it("production missing PIPELINES_TOKEN is not ok, by name only", () => {
		const check = validate_env(production_without_token);
		expect(check.ok).toBe(false);
		expect(check.missing).toContain("PIPELINES_TOKEN");
	});

	it("full production env is ok", () => {
		const check = validate_env(production_env);
		expect(check.ok).toBe(true);
		expect(check.missing).toEqual([]);
	});

	it("preview without PIPELINES_TOKEN is ok (by design)", () => {
		const check = validate_env(preview_env);
		expect(check.ok).toBe(true);
		expect(check.missing).toEqual([]);
	});

	it("preview carrying the production-only PIPELINES_TOKEN is not ok", () => {
		const check = validate_env(preview_with_token);
		expect(check.ok).toBe(false);
		expect(check.missing).toContain("PIPELINES_TOKEN");
	});

	it("either environment missing PIPELINES_SESSIONS is not ok", () => {
		const production_check = validate_env(production_without_sessions);
		expect(production_check.ok).toBe(false);
		expect(production_check.missing).toContain("PIPELINES_SESSIONS");

		const preview_check = validate_env(preview_without_sessions);
		expect(preview_check.ok).toBe(false);
		expect(preview_check.missing).toContain("PIPELINES_SESSIONS");
	});

	it("dev/test environments are permissive", () => {
		expect(validate_env({ ENVIRONMENT: "test" })).toEqual({ ok: true, missing: [] });
		expect(validate_env({})).toEqual({ ok: true, missing: [] });
	});

	// devpad-inbox (task 1.2, AD-2/AD-21 r3) — the GitHub App credential set
	// is the same all-or-none group in BOTH environments (task 6.6 flipped
	// preview from forbidden to optional-with-a-separate-App).
	it("a full GITHUB_APP_* set passes in production", () => {
		const check = validate_env(production_env_with_app);
		expect(check.ok).toBe(true);
		expect(check.missing).toEqual([]);
	});

	it("a partial GITHUB_APP_* set fails in production, by name", () => {
		const check = validate_env(production_app_partial);
		expect(check.ok).toBe(false);
		expect(check.missing).toContain("GITHUB_APP_PRIVATE_KEY");
	});

	it("production with NO GITHUB_APP_* field is ok (typed not_configured, not an error)", () => {
		expect(validate_env(production_env).ok).toBe(true);
	});

	it("a full GITHUB_APP_* set passes on preview (the separate staging App)", () => {
		const check = validate_env(preview_with_app);
		expect(check.ok).toBe(true);
		expect(check.missing).toEqual([]);
	});

	it("a partial GITHUB_APP_* set fails on preview, by absent name", () => {
		const check = validate_env(preview_app_partial);
		expect(check.ok).toBe(false);
		expect(check.missing).toContain("GITHUB_APP_PRIVATE_KEY");
	});

	it("preview with NO GITHUB_APP_* field is ok (staging answers 501 not_configured)", () => {
		expect(validate_env(preview_env).ok).toBe(true);
	});

	it("a valid GITHUB_MIRROR_CREATES_PER_REPO_HOUR passes in both environments", () => {
		expect(validate_env({ ...production_env, GITHUB_MIRROR_CREATES_PER_REPO_HOUR: "50" }).ok).toBe(true);
		expect(validate_env(preview_with_valid_cap).ok).toBe(true);
	});

	it.each(["0", "abc", "-3", "1.5"])("a malformed mirror cap %s is a misconfiguration, by name", (value) => {
		const check = validate_env({ ...preview_env, GITHUB_MIRROR_CREATES_PER_REPO_HOUR: value });
		expect(check.ok).toBe(false);
		expect(check.missing).toContain("GITHUB_MIRROR_CREATES_PER_REPO_HOUR");
	});

	it("the configured variant carries the mirror cap — default 30, var overrides", () => {
		expect(DEFAULT_MIRROR_CREATE_CAP).toBe(30);
		const defaulted = github_app_setting(production_env_with_app);
		if ("kind" in defaulted) throw new Error("production_env_with_app should be configured");
		expect(defaulted.mirror_create_cap_per_repo_hour).toBe(30);

		const overridden = github_app_setting(preview_with_valid_cap);
		if ("kind" in overridden) throw new Error("preview_with_valid_cap should be configured");
		expect(overridden.mirror_create_cap_per_repo_hour).toBe(50);

		// A malformed var stays a runtime no-op (default applies) — the
		// misconfiguration is surfaced by validate_env / /health above.
		const malformed = github_app_setting(preview_with_bad_cap);
		if ("kind" in malformed) throw new Error("preview_with_bad_cap should still be configured");
		expect(malformed.mirror_create_cap_per_repo_hour).toBe(30);
	});
});

describe("check_project_allowlist", () => {
	it("is keyed by environment, by project name", () => {
		expect(check_project_allowlist.production).toEqual(["devpad", "chamber"]);
		expect(check_project_allowlist.preview).toEqual(["devpad"]);
	});
});

describe("/health", () => {
	const health_body_schema = z.object({
		status: z.string(),
		timestamp: z.string(),
		config_ok: z.boolean(),
		missing: z.array(z.string()),
	});

	it("reports 200 with config_ok on a fully configured production env", async () => {
		const response = await fetch_health(production_env);
		const body = health_body_schema.parse(await response.json());
		expect(response.status).toBe(200);
		expect(body.status).toBe("ok");
		expect(body.config_ok).toBe(true);
		expect(body.missing).toEqual([]);
		expect(typeof body.timestamp).toBe("string");
	});

	it("reports 503 with config_ok false and the missing binding name", async () => {
		const response = await fetch_health(production_without_token);
		const body = health_body_schema.parse(await response.json());
		expect(response.status).toBe(503);
		expect(body.config_ok).toBe(false);
		expect(body.missing).toContain("PIPELINES_TOKEN");
	});

	it("never includes binding or secret values, only names", async () => {
		const ok_response = await fetch_health(production_env);
		const ok_text = await ok_response.text();
		expect(ok_text).not.toContain("pipelines-token-value");
		expect(ok_text).not.toContain("gh-secret-value");
		expect(ok_text).not.toContain("jwt-secret-value");
		expect(ok_text).not.toContain("pulse-internal-key-value");

		const degraded_response = await fetch_health(production_without_token);
		const degraded_text = await degraded_response.text();
		expect(degraded_text).toContain("PIPELINES_TOKEN");
		expect(degraded_text).not.toContain("pipelines-token-value");
		expect(degraded_text).not.toContain("gh-secret-value");
	});
});
