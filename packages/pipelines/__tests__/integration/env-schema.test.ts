/**
 * @module pipelines/__tests__/integration/env-schema
 *
 * Orchestrator env contract: `validate_env` + the `/health` route.
 *
 * - a complete env validates ok
 * - missing a required binding (`CLOUDFLARE`) or a required deploy
 *   secret (`OIDC_SESSION_SIGNING_KEY`) → not ok, name reported
 * - `GET /health` reports `{ status, timestamp, config_ok, missing: [] }`,
 *   503 when the env is incomplete, and `missing` is always empty —
 *   the route is unauthenticated, so binding values must never appear.
 */

import { TEST_OPERATORS } from "./helpers";
import { Database as BunSqlite } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createBunDatabase } from "@devpad/schema/database/bun";
import { REQUIRED_DEPLOY_SECRETS, validate_env } from "../../src/env-schema";
import { make_routes, type RoutesDeps } from "../../src/routes";

type test_env = Record<string, unknown>;

const make_deps = (): RoutesDeps => ({
	db: createBunDatabase(new BunSqlite(":memory:")),
	operators: TEST_OPERATORS,
	do_router: { get: () => ({ fetch: async () => new Response("", { status: 500 }) }) },
	manifests: { get: async () => null },
	templates: { resolve: async () => null },
	lineage: { previous: async () => null },
});

const full_env = (overrides: Record<string, unknown> = {}): test_env => ({
	DB: {},
	CORPUS_BUCKET: {},
	PIPELINE_RUNS: {},
	ANTHROPIC: {},
	CLOUDFLARE: {},
	PULSE: {},
	ENVIRONMENT: "production",
	PIPELINES_OPERATOR_IDS: "user_test",
	CF_API_TOKEN: { get: async () => "cf-token" },
	PIPELINES_TOKEN: { get: async () => "pipelines-token" },
	OIDC_SESSION_SIGNING_KEY: { get: async () => "signing-key" },
	...overrides,
});

describe("REQUIRED_DEPLOY_SECRETS", () => {
	test("lists the three secrets the deploy guard requires", () => {
		expect([...REQUIRED_DEPLOY_SECRETS].toSorted()).toEqual([
			"CF_API_TOKEN",
			"OIDC_SESSION_SIGNING_KEY",
			"PIPELINES_TOKEN",
		]);
	});
});

describe("validate_env", () => {
	test("full env is ok", () => {
		const verdict = validate_env(full_env());
		expect(verdict.ok).toBe(true);
		expect(verdict.missing).toEqual([]);
	});

	test("optional bindings may be absent", () => {
		const verdict = validate_env(full_env({ GITHUB: undefined, PULSE_READ_KEY: undefined }));
		expect(verdict.ok).toBe(true);
	});

	test("missing CLOUDFLARE is not ok", () => {
		const { CLOUDFLARE: _omitted, ...rest } = full_env();
		const verdict = validate_env(rest);
		expect(verdict.ok).toBe(false);
		expect(verdict.missing).toEqual(["CLOUDFLARE"]);
	});

	test("missing OIDC_SESSION_SIGNING_KEY is not ok", () => {
		const { OIDC_SESSION_SIGNING_KEY: _omitted, ...rest } = full_env();
		const verdict = validate_env(rest);
		expect(verdict.ok).toBe(false);
		expect(verdict.missing).toEqual(["OIDC_SESSION_SIGNING_KEY"]);
	});

	test("a bad ENVIRONMENT value is reported by name", () => {
		const verdict = validate_env(full_env({ ENVIRONMENT: "prod" }));
		expect(verdict.ok).toBe(false);
		expect(verdict.missing).toEqual(["ENVIRONMENT"]);
	});

	test("a malformed secret shape is reported by name", () => {
		const verdict = validate_env(full_env({ PIPELINES_TOKEN: { get: "not-a-function" } }));
		expect(verdict.ok).toBe(false);
		expect(verdict.missing).toEqual(["PIPELINES_TOKEN"]);
	});

	test("empty env reports every required name", () => {
		const verdict = validate_env({});
		const expected = [
			"ANTHROPIC",
			"CF_API_TOKEN",
			"CLOUDFLARE",
			"CORPUS_BUCKET",
			"DB",
			"ENVIRONMENT",
			"OIDC_SESSION_SIGNING_KEY",
			"PIPELINES_OPERATOR_IDS",
			"PIPELINES_TOKEN",
			"PIPELINE_RUNS",
			"PULSE",
		];
		expect([...verdict.missing].toSorted()).toEqual(expected);
	});

	test("a non-object env falls back to the required names", () => {
		const verdict = validate_env(undefined);
		expect(verdict.ok).toBe(false);
		expect(verdict.missing).toContain("CLOUDFLARE");
		expect(verdict.missing).toContain("DB");
	});
});

describe("GET /health", () => {
	test("reports ok with 200 for a complete env", async () => {
		const app = make_routes(() => make_deps());
		const res = await app.request("/health", {}, full_env());
		expect(res.status).toBe(200);
		const body: unknown = await res.json();
		expect(body).toMatchObject({
			status: "ok",
			config_ok: true,
			missing: [],
		});
	});

	test("503 naming nothing when the env is incomplete", async () => {
		const { OIDC_SESSION_SIGNING_KEY: _omitted, ...incomplete } = full_env();
		const app = make_routes(() => make_deps());
		const res = await app.request("/health", {}, incomplete);
		expect(res.status).toBe(503);
		const body: unknown = await res.json();
		expect(body).toMatchObject({
			status: "degraded",
			config_ok: false,
			missing: [],
		});
		// the unauthenticated response must echo neither binding names
		// nor values from the env
		const rendered = JSON.stringify(body);
		for (const value of ["OIDC_SESSION_SIGNING_KEY", "cf-token", "pipelines-token", "signing-key"]) {
			expect(rendered).not.toContain(value);
		}
	});
});
