import { defineConfig } from "@playwright/test";
import { port_conflict, repo_root, resolve_ports } from "./tests/shared/ports";

/**
 * E2E test configuration for multiple environments:
 * - local: Run against local dev server (packages/worker)
 * - staging: Run against staging deployment (Cloudflare Workers)
 *
 * Set TEST_ENV environment variable to switch between environments
 */

const TEST_ENV = process.env.TEST_ENV || "local";

// Environment-specific configurations
//
// Local dev is TWO servers: the Astro frontend serves PAGES and proxies /api +
// /health to the worker (apps/main/astro.config.mjs). The worker serves ONLY
// /api/v1 + /health and 404s page routes. Both must boot for the page suite to
// render, so `webServer` is an array. NODE_ENV=test on the Astro process enables
// the fake-auth middleware (apps/main/src/middleware.ts) which resolves the fake
// user to id "test-user-e2e". Ports are per checkout (tests/shared/ports.ts).
const ports = resolve_ports();
const app_origin = `http://localhost:${String(ports.app)}`;
const api_origin = `http://localhost:${String(ports.api)}`;

// `reuseExistingServer` must never attach to another checkout's server.
if (TEST_ENV === "local") {
	for (const port of [ports.app, ports.api]) {
		const conflict = port_conflict(port, repo_root);
		if (conflict !== null) throw new Error(conflict);
	}
}

const environments = {
	local: {
		baseURL: app_origin,
		webServer: [
			{
				command: "bun run --filter=@devpad/app dev",
				url: app_origin,
				env: {
					NODE_ENV: "test",
					PORT: String(ports.app),
					API_PROXY_TARGET: api_origin,
					PUBLIC_API_SERVER_URL: `${api_origin}/api/v1`,
				},
				reuseExistingServer: !process.env.CI,
				timeout: 120 * 1000,
				stdout: "pipe" as const,
				stderr: "pipe" as const,
			},
			{
				command: "cd packages/worker && DATABASE_FILE=../../database/test.db PIPELINES_OPERATOR_IDS= bun run dev",
				url: `${api_origin}/health`,
				env: {
					PORT: String(ports.api),
					API_URL: api_origin,
				},
				reuseExistingServer: !process.env.CI,
				timeout: 120 * 1000,
				stdout: "pipe" as const,
				stderr: "pipe" as const,
			},
		],
	},
	staging: {
		baseURL: process.env.STAGING_URL || "https://staging.devpad.tools",
		webServer: undefined, // Testing against deployed staging
	},
};

function isKnownEnv(value: string): value is keyof typeof environments {
	return value in environments;
}

if (!isKnownEnv(TEST_ENV)) {
	throw new Error(`Invalid TEST_ENV: ${TEST_ENV}. Must be one of: local, staging`);
}

const config = environments[TEST_ENV];

export default defineConfig({
	testDir: "./tests/e2e",
	/* Run tests in files in parallel */
	fullyParallel: true,
	/* Fail the build on CI if you accidentally left test.only in the source code. */
	forbidOnly: !!process.env.CI,
	/* Retry once on CI. A test that only passes on retry is a FLAKE and fails the run
	   (failOnFlakyTests), so CI is red whenever a spec is unstable. Locally: 0. */
	retries: process.env.CI ? 1 : 0,
	/* Fail the CI run if any test is reported flaky (passed after a retry).
	   Playwright >= 1.43; default is already true when no retries are configured. */
	failOnFlakyTests: !!process.env.CI,
	/* Opt out of parallel tests on CI. */
	workers: process.env.CI ? 1 : undefined,
	/* Global timeout for each test */
	timeout: 45 * 1000,
	/* Global test timeout */
	globalTimeout: 10 * 60 * 1000, // 10 minutes
	/* Reporter to use. See https://playwright.dev/docs/test-reporters */
	reporter: process.env.CI
		? [["html", { outputFolder: ".playwright/playwright-report", open: "never" }], ["list"], ["github"]]
		: [["html", { outputFolder: ".playwright/playwright-report", open: "never" }], ["list"]],

	/* Shared settings for all projects */
	use: {
		/* Base URL to use in actions like `await page.goto('/')` */
		baseURL: config.baseURL,
		/* Keep a trace for the FAILED attempt even when a later retry passes, so a
		   flaky test's first failure (the one that fails the CI run) is inspectable. */
		trace: "retain-on-failure",
	},

	/* Run your local dev server before starting the tests (only for local environment) */
	webServer: config.webServer,
});
