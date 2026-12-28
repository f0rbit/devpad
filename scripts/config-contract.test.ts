/**
 * Tests for the config-contract library (phase 3, task 3.2).
 *
 * The static preflight fixtures are derived from the REAL wrangler.toml /
 * infra.ts by line surgery, so the "current real config passes" case and
 * the "removing X fails" case always exercise the same shape.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Result } from "@f0rbit/corpus";
import {
	live_diff,
	preflight,
	script_env,
	type LiveDiffError,
	type LiveDiffReport,
	type PreflightError,
	type PreflightReport,
	type Violation,
} from "./config-contract";
import { worker_binding_specs } from "../packages/worker/src/env-schema";

const ROOT = join(import.meta.dir, "..");
const real_toml = readFileSync(join(ROOT, "wrangler.toml"), "utf8");
const real_infra = readFileSync(join(ROOT, "packages", "pipelines", "infra.ts"), "utf8");

const violations_of = (result: Result<PreflightReport, PreflightError>): Violation[] =>
	result.ok
		? result.value.violations
		: [{ rule: "preflight_error", name: result.error.kind, message: result.error.message }];

const live_violations_of = (result: Awaited<ReturnType<typeof live_diff>>): Violation[] =>
	result.ok
		? result.value.violations
		: [{ rule: "live_error", name: result.error.kind, message: result.error.message }];

const secret_names_of = (result: Result<PreflightReport, PreflightError>): string[] =>
	result.ok ? result.value.secrets_required : [];

const has_violation = (violations: Violation[], rule: string, name: string): boolean =>
	violations.some((violation) => violation.rule === rule && violation.name === name);

const strip_var = (toml_text: string, name: string): string =>
	toml_text
		.split("\n")
		.filter((line) => !line.startsWith(`${name} = `))
		.join("\n");

const strip_preview_services = (toml_text: string): string => {
	const lines = toml_text.split("\n");
	const start = lines.findIndex((line) => line.trim() === "[[env.preview.services]]");
	if (start === -1) return toml_text;
	let end = start + 1;
	while (end < lines.length && !lines[end].startsWith("[")) end += 1;
	return [...lines.slice(0, start), ...lines.slice(end)].join("\n");
};

const infra_with = (keys: string[]): string =>
	`const bindings: Bindings = {\n${keys.map((key) => `\t${key}: value,\n`).join("")}};\n\nbindings.PULSE_PROJECT_ID = pulse_project_id;\n`;

// devpad-inbox (AD-21 r3, task 6.6) — inject a var right after an
// ENVIRONMENT line: `ENVIRONMENT = "production"` is unique to top-level
// [vars], `ENVIRONMENT = "preview"` unique to [env.preview.vars].
const inject_var = (toml_text: string, scope: "production" | "preview", name: string, value: string): string =>
	toml_text.replace(`ENVIRONMENT = "${scope}"`, `ENVIRONMENT = "${scope}"\n${name} = "${value}"`);

const full_bindings = [
	"ENVIRONMENT",
	"DB",
	"CORPUS_BUCKET",
	"PIPELINE_RUNS",
	"ANTHROPIC",
	"PULSE",
	"CLOUDFLARE",
	"CF_ACCOUNT_ID",
	"OIDC_EXPECTED_AUDIENCE",
	"OIDC_SESSION_SIGNING_KEY",
	"CF_API_TOKEN",
	"PIPELINES_TOKEN",
	"PIPELINES_OPERATOR_IDS",
];

const cf_type_for: Record<string, string> = {
	var: "plain_text",
	secret: "secret_text",
	secrets_store: "secrets_store_secret",
	d1: "d1",
	r2: "r2_bucket",
	do: "durable_object_namespace",
	queue: "queue",
	service: "service",
};

const bindings_for = (env: "production" | "preview"): Array<{ name: string; type: string }> =>
	worker_binding_specs(env)
		.filter((spec) => spec.requirement === "required")
		.map((spec) => ({ name: spec.name, type: cf_type_for[spec.kind] ?? "unmodelled" }));

const fake_cf = (bindings: Array<{ name: string; type: string }>) => ({
	account_id: "acct_test",
	token: "tok_test_never_printed",
	fetch: async (): Promise<Response> =>
		new Response(JSON.stringify({ success: true, result: { bindings } }), { status: 200 }),
});

describe("preflight main", () => {
	const with_var = (scope: "production" | "preview", name: string, value: string): string =>
		inject_var(real_toml, scope, name, value);
	const with_shared_var = (name: string, production_value: string, preview_value: string): string =>
		inject_var(inject_var(real_toml, "production", name, production_value), "preview", name, preview_value);

	test("the real wrangler.toml passes production", () => {
		const result = preflight({ worker: "main", env: "production", wrangler_toml: real_toml });
		expect(result.ok).toBe(true);
		expect(violations_of(result)).toEqual([]);
	});

	test("the real wrangler.toml passes preview", () => {
		const result = preflight({ worker: "main", env: "preview", wrangler_toml: real_toml });
		expect(result.ok).toBe(true);
		expect(violations_of(result)).toEqual([]);
	});

	test("production requires the required secrets by name (must exist at deploy)", () => {
		const result = preflight({ worker: "main", env: "production", wrangler_toml: real_toml });
		const secrets = secret_names_of(result);
		expect(secrets).toContain("PIPELINES_TOKEN");
		expect(secrets).toContain("JWT_SECRET");
		expect(secrets).toContain("PULSE_INTERNAL_KEY");
	});

	test("removing PIPELINES_API_BASE from [vars] fails production with that name", () => {
		const stripped = strip_var(real_toml, "PIPELINES_API_BASE");
		const result = preflight({ worker: "main", env: "production", wrangler_toml: stripped });
		const names = violations_of(result).map((violation) => violation.name);
		expect(names).toContain("PIPELINES_API_BASE");
	});

	test("removing PIPELINES_SESSIONS from [env.preview] fails preview with that name", () => {
		const stripped = strip_preview_services(real_toml);
		const result = preflight({ worker: "main", env: "preview", wrangler_toml: stripped });
		const names = violations_of(result).map((violation) => violation.name);
		expect(names).toContain("PIPELINES_SESSIONS");
	});

	test("preview tolerates a missing PIPELINES_API_BASE var (optional by design)", () => {
		const stripped = strip_var(real_toml, "PIPELINES_API_BASE");
		const result = preflight({ worker: "main", env: "preview", wrangler_toml: stripped });
		expect(violations_of(result)).toEqual([]);
	});

	test("a var declared only at top level does NOT satisfy preview", () => {
		const [head, preview_tail] = real_toml.split("[env.preview.vars]");
		const stripped = `${head}[env.preview.vars]${strip_var(preview_tail, "PULSE_API_BASE")}`;
		const result = preflight({ worker: "main", env: "preview", wrangler_toml: stripped });
		expect(has_violation(violations_of(result), "missing_required", "PULSE_API_BASE")).toBe(true);
	});

	test("a binding declared under the wrong section kind fails with kind_mismatch", () => {
		const mismatched = `${real_toml}\n[[r2_buckets]]\nbinding = "DB"\n`;
		const result = preflight({ worker: "main", env: "production", wrangler_toml: mismatched });
		expect(has_violation(violations_of(result), "kind_mismatch", "DB")).toBe(true);
	});

	test("a wrong ENVIRONMENT var value fails with wrong_environment", () => {
		const wrong = real_toml.replace('ENVIRONMENT = "production"', 'ENVIRONMENT = "staging"');
		const result = preflight({ worker: "main", env: "production", wrangler_toml: wrong });
		expect(violations_of(result).some((violation) => violation.rule === "wrong_environment")).toBe(true);
	});

	test("invalid TOML is a bad_toml error, not a violation list", () => {
		const result = preflight({ worker: "main", env: "production", wrangler_toml: "not [ valid" });
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.kind).toBe("bad_toml");
	});

	test("preview preflight without an [env.preview] section is a bad_toml error", () => {
		const production_only = real_toml.split("[env.preview]")[0] ?? "";
		const result = preflight({ worker: "main", env: "preview", wrangler_toml: production_only });
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.kind).toBe("bad_toml");
	});

	test("a preview GITHUB_APP_ID equal to production's fails with a named violation", () => {
		const shared = with_shared_var("GITHUB_APP_ID", "9912", "9912");
		const result = preflight({ worker: "main", env: "preview", wrangler_toml: shared });
		expect(has_violation(violations_of(result), "preview_github_app_shared", "GITHUB_APP_ID")).toBe(true);
	});

	test("a preview GITHUB_APP_SLUG equal to production's fails with a named violation", () => {
		const shared = with_shared_var("GITHUB_APP_SLUG", "devpad-app", "devpad-app");
		const result = preflight({ worker: "main", env: "preview", wrangler_toml: shared });
		expect(has_violation(violations_of(result), "preview_github_app_shared", "GITHUB_APP_SLUG")).toBe(true);
	});

	test("a differing preview App id passes the isolation check", () => {
		const shared = with_shared_var("GITHUB_APP_ID", "9912", "7001");
		const result = preflight({ worker: "main", env: "preview", wrangler_toml: shared });
		expect(violations_of(result)).toEqual([]);
	});

	test("an App var present on only one side is not comparable and passes", () => {
		const production_only = with_var("production", "GITHUB_APP_ID", "9912");
		expect(violations_of(preflight({ worker: "main", env: "preview", wrangler_toml: production_only }))).toEqual([]);
		const preview_only = with_var("preview", "GITHUB_APP_SLUG", "devpad-staging");
		expect(violations_of(preflight({ worker: "main", env: "preview", wrangler_toml: preview_only }))).toEqual([]);
	});

	test("production preflight ignores the isolation check (preview-vs-production only)", () => {
		const shared = with_shared_var("GITHUB_APP_ID", "9912", "9912");
		const result = preflight({ worker: "main", env: "production", wrangler_toml: shared });
		expect(violations_of(result)).toEqual([]);
	});

	test("an optional GITHUB_MIRROR_CREATES_PER_REPO_HOUR var passes in both environments", () => {
		const with_cap = with_var("preview", "GITHUB_MIRROR_CREATES_PER_REPO_HOUR", "50");
		expect(violations_of(preflight({ worker: "main", env: "preview", wrangler_toml: with_cap }))).toEqual([]);
		expect(violations_of(preflight({ worker: "main", env: "production", wrangler_toml: with_cap }))).toEqual([]);
	});
});

describe("preflight orchestrator", () => {
	test("the real packages/pipelines/infra.ts passes", () => {
		const result = preflight({ worker: "orchestrator", env: "production", infra_source: real_infra });
		expect(result.ok).toBe(true);
		expect(violations_of(result)).toEqual([]);
	});

	test("a fixture carrying every required binding passes (kind checks are infra.ts's job)", () => {
		const result = preflight({ worker: "orchestrator", env: "production", infra_source: infra_with(full_bindings) });
		expect(result.ok).toBe(true);
		expect(violations_of(result)).toEqual([]);
	});

	test("removing the CLOUDFLARE binding fails with that name", () => {
		const source = infra_with(full_bindings.filter((key) => key !== "CLOUDFLARE"));
		const result = preflight({ worker: "orchestrator", env: "production", infra_source: source });
		const names = violations_of(result).map((violation) => violation.name);
		expect(names).toContain("CLOUDFLARE");
	});

	test("deploy-required secrets absent from the IaC bindings are listed as must-exist-at-deploy", () => {
		const source = infra_with(
			full_bindings.filter((key) => key !== "CF_API_TOKEN" && key !== "OIDC_SESSION_SIGNING_KEY"),
		);
		const result = preflight({ worker: "orchestrator", env: "production", infra_source: source });
		const secrets = secret_names_of(result);
		expect(secrets).toContain("CF_API_TOKEN");
		expect(secrets).toContain("OIDC_SESSION_SIGNING_KEY");
	});

	test("a source without the bindings block is a bad_infra error", () => {
		const result = preflight({ worker: "orchestrator", env: "production", infra_source: "const x = 1;\n" });
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.kind).toBe("bad_infra");
	});
});

describe("script_env", () => {
	test("preview script maps to preview, the others to production", () => {
		expect(script_env("devpad-unified-preview")).toBe("preview");
		expect(script_env("devpad-unified")).toBe("production");
		expect(script_env("devpad-pipelines")).toBe("production");
	});
});

describe("live_diff", () => {
	test("a live production Worker carrying every required binding is clean", async () => {
		const live_bindings = bindings_for("production");
		const result = await live_diff({
			script: "devpad-unified",
			env_schema_env: "production",
			cf: fake_cf(live_bindings),
		});
		expect(result.ok).toBe(true);
		expect(live_violations_of(result)).toEqual([]);
		if (!result.ok) return;
		// the CLI summary counts the LIVE bindings checked — never "0 declared names checked"
		expect(result.value.live_bindings).toEqual(live_bindings.map((binding) => binding.name).toSorted());
	});

	test("a missing binding is a violation with its name", async () => {
		const missing_db = bindings_for("production").filter((binding) => binding.name !== "DB");
		const result = await live_diff({
			script: "devpad-unified",
			env_schema_env: "production",
			cf: fake_cf(missing_db),
		});
		expect(has_violation(live_violations_of(result), "missing_required", "DB")).toBe(true);
	});

	test("a bound binding with the wrong CF type is an unexpected_type violation", async () => {
		const wrong_types = bindings_for("production").map((binding) =>
			binding.name === "DB" ? { name: binding.name, type: "r2_bucket" } : binding,
		);
		const result = await live_diff({
			script: "devpad-unified",
			env_schema_env: "production",
			cf: fake_cf(wrong_types),
		});
		expect(has_violation(live_violations_of(result), "unexpected_type", "DB")).toBe(true);
	});

	test("a clean preview Worker is clean", async () => {
		const result = await live_diff({
			script: "devpad-unified-preview",
			env_schema_env: "preview",
			cf: fake_cf(bindings_for("preview")),
		});
		expect(result.ok).toBe(true);
		expect(live_violations_of(result)).toEqual([]);
	});

	test("preview with PIPELINES_TOKEN bound is a forbidden_present violation", async () => {
		const with_token = [...bindings_for("preview"), { name: "PIPELINES_TOKEN", type: "secret_text" }];
		const result = await live_diff({
			script: "devpad-unified-preview",
			env_schema_env: "preview",
			cf: fake_cf(with_token),
		});
		const violations = live_violations_of(result);
		expect(
			violations.some((violation) => violation.rule === "forbidden_present" && violation.name === "PIPELINES_TOKEN"),
		).toBe(true);
	});

	test("a live missing secret is a violation (secrets are provable live)", async () => {
		const missing_secret = bindings_for("production").filter((binding) => binding.name !== "JWT_SECRET");
		const result = await live_diff({
			script: "devpad-unified",
			env_schema_env: "production",
			cf: fake_cf(missing_secret),
		});
		expect(has_violation(live_violations_of(result), "missing_required", "JWT_SECRET")).toBe(true);
	});

	test("env_schema_env mismatching the script is a bad_script_env error", async () => {
		const result = await live_diff({
			script: "devpad-unified",
			env_schema_env: "preview",
			cf: fake_cf(bindings_for("preview")),
		});
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.kind).toBe("bad_script_env");
	});

	test("a non-envelope CF response is a bad_response error", async () => {
		const bad_cf = {
			account_id: "acct_test",
			token: "tok_test_never_printed",
			fetch: async (): Promise<Response> => new Response(JSON.stringify({ nope: true }), { status: 200 }),
		};
		const result: Result<LiveDiffReport, LiveDiffError> = await live_diff({
			script: "devpad-unified",
			env_schema_env: "production",
			cf: bad_cf,
		});
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.kind).toBe("bad_response");
	});

	test("a rejecting fetch is a fetch_failed error", async () => {
		const broken_cf = {
			account_id: "acct_test",
			token: "tok_test_never_printed",
			fetch: (): Promise<Response> => Promise.reject(new Error("network down")),
		};
		const result: Result<LiveDiffReport, LiveDiffError> = await live_diff({
			script: "devpad-unified",
			env_schema_env: "production",
			cf: broken_cf,
		});
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.kind).toBe("fetch_failed");
	});
});
