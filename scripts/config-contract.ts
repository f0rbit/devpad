/**
 * Config contract (phase 3, task 3.2): static preflight + live binding diff.
 *
 * `preflight` — BEFORE a deploy, check that every binding the env-schema
 * requires for the target environment is declared in the IaC source:
 * - main: `wrangler.toml` — top-level sections for production,
 *   `[env.preview.*]` sections for preview. Neither vars nor binding arrays
 *   (d1/r2/queues/services) inherit from the top level, so every preview
 *   var and binding must be declared under `[env.preview.*]` explicitly.
 * - orchestrator: `packages/pipelines/infra.ts`'s `bindings` object keys
 *   (infra.ts's typed `Bindings` enforces kinds at compile time, so the
 *   static check is name presence only).
 * Secrets cannot be checked statically — required secret names are
 * reported as "must exist at deploy" (names only; the deploy workflows
 * verify them via `wrangler secret list`, task 3.9).
 *
 * `live_diff` — fetch the deployed Worker's bindings from the CF API
 * (`GET /accounts/{acct}/workers/scripts/{script}/settings`) and diff them
 * against the same schema: missing required, forbidden-but-present,
 * unexpected-type. Secrets come back as name+type only, so presence is
 * provable here while values never surface.
 *
 * Pure core (`preflight`, `live_diff`), thin CLI shell. Exit codes:
 * 0 clean, 1 violations, 2 usage/env error. Values are never printed.
 */
// The import chain (worker env-schema -> @devpad/schema/bindings) references
// Workers ambient types; this reference makes them resolve under the root
// tsconfig (types: ["bun"]), which has no workers-types `types` entry.
/// <reference types="@cloudflare/workers-types" />
import { err, ok, try_catch, try_catch_async, type Result } from "@f0rbit/corpus";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as toml_parse } from "smol-toml";
import { z } from "zod";
import {
	worker_binding_specs,
	type BindingKind as WorkerBindingKind,
	type BindingSpec as WorkerBindingSpec,
	type Requirement,
} from "../packages/worker/src/env-schema";
import {
	pipeline_binding_specs,
	type BindingKind as PipelineBindingKind,
	type BindingSpec as PipelineBindingSpec,
} from "../packages/pipelines/src/env-schema";

export type ContractKind = WorkerBindingKind | PipelineBindingKind;
export type ContractSpec = { name: string; kind: ContractKind; requirement: Requirement };

export type Violation = { rule: string; name: string; message: string };

export type PreflightError = { kind: "bad_toml" | "bad_infra"; message: string };

export type PreflightReport = {
	worker: "main" | "orchestrator";
	env: "production" | "preview";
	violations: Violation[];
	/** Required secrets that cannot be checked statically — verify names exist at deploy time. */
	secrets_required: string[];
	/** Secrets forbidden on this environment by design (e.g. preview PIPELINES_TOKEN). */
	secrets_forbidden: string[];
	declared: string[];
};

export type PreflightInput =
	| { worker: "main"; env: "production" | "preview"; wrangler_toml: string }
	| { worker: "orchestrator"; env: "production"; infra_source: string };

const specs_for = (worker: "main" | "orchestrator", env: "production" | "preview"): ContractSpec[] => {
	if (worker === "orchestrator") {
		const specs: PipelineBindingSpec[] = pipeline_binding_specs();
		return specs;
	}
	const specs: WorkerBindingSpec[] = worker_binding_specs(env);
	return specs;
};

const is_secret_kind = (kind: ContractKind): boolean => kind === "secret" || kind === "secrets_store";

/**
 * One diff pass over the schema's specs against a name -> observed-kind
 * map. `"unknown"` marks a declared name whose kind the IaC source cannot
 * express (infra.ts bindings keys); the kind check is skipped there.
 */
const diff_specs = (
	specs: readonly ContractSpec[],
	declared: ReadonlyMap<string, ContractKind | "unknown">,
): Pick<PreflightReport, "violations" | "secrets_required" | "secrets_forbidden"> => {
	const violations: Violation[] = [];
	const secrets_required: string[] = [];
	const secrets_forbidden: string[] = [];
	for (const spec of specs) {
		const observed = declared.get(spec.name);
		if (observed === undefined) {
			if (is_secret_kind(spec.kind)) {
				if (spec.requirement === "required") secrets_required.push(spec.name);
				if (spec.requirement === "forbidden") secrets_forbidden.push(spec.name);
				continue;
			}
			if (spec.requirement === "required")
				violations.push({
					rule: "missing_required",
					name: spec.name,
					message: `required ${spec.kind} binding "${spec.name}" is not declared in the IaC source`,
				});
			continue;
		}
		if (spec.requirement === "forbidden") {
			violations.push({
				rule: "forbidden_present",
				name: spec.name,
				message: `"${spec.name}" is forbidden on this environment by design but declared in the IaC source`,
			});
			continue;
		}
		if (observed !== "unknown" && observed !== spec.kind)
			violations.push({
				rule: "kind_mismatch",
				name: spec.name,
				message: `"${spec.name}" is declared as ${observed} but the schema expects ${spec.kind}`,
			});
	}
	return { violations, secrets_required, secrets_forbidden };
};

// ---------------------------------------------------------------------------
// main worker: wrangler.toml
// ---------------------------------------------------------------------------

type TomlTable = Record<string, unknown>;

const is_record = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const as_records = (value: unknown): TomlTable[] => (Array.isArray(value) ? value : [value]).filter(is_record);

const table_at = (root: TomlTable, path: readonly string[]): unknown =>
	path.reduce<unknown>((acc, key) => (is_record(acc) ? acc[key] : undefined), root);

const preview_scope_of = (root: TomlTable): TomlTable | null => {
	if (!is_record(root.env)) return null;
	const preview = root.env.preview;
	return is_record(preview) ? preview : null;
};

const TOML_BINDING_SECTIONS: ReadonlyArray<{ path: readonly string[]; kind: WorkerBindingKind }> = [
	{ path: ["d1_databases"], kind: "d1" },
	{ path: ["r2_buckets"], kind: "r2" },
	{ path: ["queues", "producers"], kind: "queue" },
	{ path: ["services"], kind: "service" },
];

/**
 * Declared names in a wrangler.toml, keyed by kind. Preview reads vars and
 * binding arrays from `[env.preview.*]` ONLY — wrangler does NOT inherit
 * top-level `[vars]` into a named environment (verified via the CF API).
 */
const declared_from_toml = (root: TomlTable, env: "production" | "preview"): Map<string, ContractKind> => {
	const declared = new Map<string, ContractKind>();
	const preview_scope = preview_scope_of(root);
	const top_vars = is_record(root.vars) ? root.vars : {};
	const env_vars = preview_scope && is_record(preview_scope.vars) ? preview_scope.vars : {};
	const vars = env === "preview" ? env_vars : top_vars;
	for (const name of Object.keys(vars)) declared.set(name, "var");
	const sections = env === "preview" ? preview_scope : null;
	for (const { path, kind } of TOML_BINDING_SECTIONS) {
		for (const section of as_records(table_at(sections ?? root, path))) {
			if (typeof section.binding === "string") declared.set(section.binding, kind);
		}
	}
	return declared;
};

const environment_value_of = (root: TomlTable, env: "production" | "preview"): string | undefined => {
	const top_vars = is_record(root.vars) ? root.vars : {};
	const preview_scope = preview_scope_of(root);
	const env_vars = preview_scope && is_record(preview_scope.vars) ? preview_scope.vars : {};
	const value = env === "production" ? top_vars.ENVIRONMENT : env_vars.ENVIRONMENT;
	return typeof value === "string" ? value : undefined;
};

/**
 * devpad-inbox (AD-21 r3, task 6.6) — the three GitHub App identity vars.
 * Secrets (PRIVATE_KEY/WEBHOOK_SECRET/CLIENT_SECRET) cannot be compared
 * statically: their guard is the task 6.0 ops checklist plus `config:live`
 * binding presence, not this check.
 */
const GITHUB_APP_IDENTITY_VARS = ["GITHUB_APP_ID", "GITHUB_APP_SLUG", "GITHUB_APP_CLIENT_ID"] as const;

/**
 * Preview App isolation (AD-21): production's App values are read from the
 * SAME wrangler.toml — the top-level `[vars]` section IS the production
 * worker's var set, so both sides of the comparison are statically
 * available. When a var is present in BOTH `[vars]` and
 * `[env.preview.vars]` with an EQUAL value, preview is pointing at the
 * production App — its webhooks and claims would land in the wrong D1 —
 * so preflight fails with a named violation. A var present on only one
 * side (or commented out as a placeholder) is not comparable and passes.
 */
const github_app_identity_violations = (root: TomlTable): Violation[] => {
	const preview_scope = preview_scope_of(root);
	const top_vars = is_record(root.vars) ? root.vars : {};
	const preview_vars = preview_scope && is_record(preview_scope.vars) ? preview_scope.vars : {};
	return GITHUB_APP_IDENTITY_VARS.flatMap((name) => {
		const production_value = top_vars[name];
		const preview_value = preview_vars[name];
		if (production_value !== preview_value || typeof production_value !== "string") return [];
		return [
			{
				rule: "preview_github_app_shared",
				name,
				message: `"${name}" is identical in [vars] and [env.preview.vars] — preview must bind a DIFFERENT GitHub App than production (AD-21); secrets cannot be compared statically (task 6.0 ops checklist + config:live)`,
			},
		];
	});
};

export const preflight = (input: PreflightInput): Result<PreflightReport, PreflightError> => {
	if (input.worker === "orchestrator") return preflight_orchestrator(input.infra_source, input.env);
	return preflight_main(input.wrangler_toml, input.env);
};

const preflight_main = (toml_text: string, env: "production" | "preview"): Result<PreflightReport, PreflightError> => {
	const parsed = try_catch(
		() => toml_parse(toml_text),
		(error): PreflightError => ({
			kind: "bad_toml",
			message: `wrangler.toml is not valid TOML: ${error instanceof Error ? error.message : String(error)}`,
		}),
	);
	if (!parsed.ok) return err(parsed.error);
	const root: TomlTable = parsed.value;
	if (env === "preview" && preview_scope_of(root) === null)
		return err({ kind: "bad_toml", message: "preview preflight needs an [env.preview] section in wrangler.toml" });
	const declared = declared_from_toml(root, env);
	const result = diff_specs(specs_for("main", env), declared);
	const environment_value = environment_value_of(root, env);
	if (environment_value !== undefined && environment_value !== env)
		result.violations.push({
			rule: "wrong_environment",
			name: "ENVIRONMENT",
			message: `ENVIRONMENT var is "${environment_value}" but this preflight targets "${env}"`,
		});
	if (env === "preview") result.violations.push(...github_app_identity_violations(root));
	return ok({
		worker: "main",
		env,
		declared: [...declared.keys()].toSorted(),
		...result,
	});
};

// ---------------------------------------------------------------------------
// orchestrator: packages/pipelines/infra.ts
// ---------------------------------------------------------------------------

/**
 * The names declared in infra.ts's `bindings` object, plus any
 * `bindings.NAME =` conditional assignments (the #158 pulse trio). Kinds
 * cannot be inferred from the source — infra.ts's typed `Bindings`
 * already enforces them at compile time — so names diff presence-only.
 */
const extract_orchestrator_names = (source: string): Set<string> => {
	const names = new Set<string>();
	const block = /const bindings: Bindings = \{([\s\S]*?)\n\};/.exec(source);
	const block_body = block?.[1] ?? "";
	for (const match of block_body.matchAll(/^[ \t]*([A-Z][A-Z0-9_]+):[ \t]/gm)) names.add(match[1]);
	for (const match of source.matchAll(/^[ \t]*bindings\.([A-Z][A-Z0-9_]+)[ \t]*=/gm)) names.add(match[1]);
	return names;
};

const preflight_orchestrator = (source: string, env: "production"): Result<PreflightReport, PreflightError> => {
	if (!/const bindings: Bindings = \{/.test(source))
		return err({
			kind: "bad_infra",
			message: "packages/pipelines/infra.ts has no `const bindings: Bindings = {` block — did its shape change?",
		});
	const declared = new Map<string, ContractKind | "unknown">();
	for (const name of extract_orchestrator_names(source)) declared.set(name, "unknown");
	const result = diff_specs(specs_for("orchestrator", env), declared);
	return ok({
		worker: "orchestrator",
		env,
		declared: [...declared.keys()].toSorted(),
		...result,
	});
};

// ---------------------------------------------------------------------------
// live diff: CF API
// ---------------------------------------------------------------------------

export type LiveScript = "devpad-unified" | "devpad-unified-preview" | "devpad-pipelines";

export type CfConfig = {
	account_id: string;
	/** CF API token — used only in the Authorization header, never printed. */
	token: string;
	/** Injectable for tests; defaults to global fetch. */
	fetch?: (url: string, init?: RequestInit) => Promise<Response>;
};

export type LiveDiffError = { kind: "bad_script_env" | "fetch_failed" | "bad_response"; message: string };

export type LiveDiffReport = {
	script: LiveScript;
	env: "production" | "preview";
	violations: Violation[];
	/** Live binding names diffed against the schema (informational, names only). */
	live_bindings: string[];
	/** Live binding names not covered by the schema (informational, names only). */
	extra_names: string[];
};

const cf_binding_schema = z.object({ name: z.string(), type: z.string() });
const cf_settings_schema = z.object({
	success: z.boolean(),
	result: z.object({ bindings: z.array(cf_binding_schema).optional() }).optional(),
});

/** Which env the schema must be checked against for a given deployed script. */
export const script_env = (script: LiveScript): "production" | "preview" =>
	script === "devpad-unified-preview" ? "preview" : "production";

const kind_matches = (cf_type: string, kind: ContractKind): boolean => {
	switch (cf_type) {
		case "plain_text":
		case "json":
			return kind === "var";
		case "secret_text":
		case "secret_key":
		case "secrets_store_secret":
			return kind === "secret" || kind === "secrets_store";
		case "d1":
			return kind === "d1";
		case "r2_bucket":
			return kind === "r2";
		case "queue":
			return kind === "queue";
		case "service":
			return kind === "service";
		case "durable_object_namespace":
			return kind === "do";
		default:
			return false;
	}
};

export const live_diff = async (input: {
	script: LiveScript;
	env_schema_env: "production" | "preview";
	cf: CfConfig;
}): Promise<Result<LiveDiffReport, LiveDiffError>> => {
	const env = script_env(input.script);
	if (input.env_schema_env !== env)
		return err({
			kind: "bad_script_env",
			message: `script ${input.script} deploys with ENVIRONMENT="${env}" — env_schema_env must be "${env}"`,
		});
	const specs = specs_for(input.script === "devpad-pipelines" ? "orchestrator" : "main", env);
	const url = `https://api.cloudflare.com/client/v4/accounts/${input.cf.account_id}/workers/scripts/${input.script}/settings`;
	const do_fetch = input.cf.fetch ?? fetch;
	const fetched = await try_catch_async(
		() => do_fetch(url, { headers: { Authorization: `Bearer ${input.cf.token}` } }),
		(error): LiveDiffError => ({
			kind: "fetch_failed",
			message: `CF settings API request failed: ${error instanceof Error ? error.message : String(error)}`,
		}),
	);
	if (!fetched.ok) return err(fetched.error);
	const res = fetched.value;
	if (!res.ok) return err({ kind: "fetch_failed", message: `CF settings API returned HTTP ${String(res.status)}` });
	const raw: unknown = await res.json();
	const parsed = cf_settings_schema.safeParse(raw);
	if (!parsed.success)
		return err({
			kind: "bad_response",
			message: `CF settings response does not match the expected envelope: ${parsed.error.issues
				.slice(0, 3)
				.map((issue) => issue.path.map(String).join("."))
				.join(", ")}`,
		});
	if (!parsed.data.success)
		return err({ kind: "bad_response", message: "CF settings API reported success:false (check the token)" });
	const bindings = parsed.data.result?.bindings;
	if (bindings === undefined) return err({ kind: "bad_response", message: "CF settings response carries no bindings" });
	const observed = new Map(bindings.map((binding) => [binding.name, binding.type] as const));
	const violations: Violation[] = [];
	for (const spec of specs) {
		const type = observed.get(spec.name);
		if (type === undefined) {
			if (spec.requirement === "required")
				violations.push({
					rule: "missing_required",
					name: spec.name,
					message: `required ${spec.kind} binding "${spec.name}" is not bound on the deployed Worker`,
				});
			continue;
		}
		if (spec.requirement === "forbidden") {
			violations.push({
				rule: "forbidden_present",
				name: spec.name,
				message: `"${spec.name}" is forbidden on ${env} by design but bound on the deployed Worker`,
			});
			continue;
		}
		if (!kind_matches(type, spec.kind))
			violations.push({
				rule: "unexpected_type",
				name: spec.name,
				message: `"${spec.name}" is bound as CF type ${type} but the schema expects kind ${spec.kind}`,
			});
	}
	const spec_names = new Set(specs.map((spec) => spec.name));
	const live_names = bindings.map((binding) => binding.name);
	return ok({
		script: input.script,
		env,
		violations,
		live_bindings: live_names.toSorted(),
		extra_names: live_names.filter((name) => !spec_names.has(name)).toSorted(),
	});
};

// ---------------------------------------------------------------------------
// CLI shell
// ---------------------------------------------------------------------------

const ROOT = join(import.meta.dir, "..");
const WRANGLER_TOML = join(ROOT, "wrangler.toml");
const ORCHESTRATOR_INFRA = join(ROOT, "packages", "pipelines", "infra.ts");
/** Same account id infra.ts carries as its CF_ACCOUNT_ID default. */
const DEFAULT_ACCOUNT_ID = "81874bc21b868deba3276f551acde354";

const usage = `usage:
  bun scripts/config-contract.ts preflight --worker main --env production|preview
  bun scripts/config-contract.ts preflight --worker orchestrator --env production
  bun scripts/config-contract.ts live --script devpad-unified|devpad-unified-preview|devpad-pipelines [--account <id>]`;

type Command =
	| { kind: "preflight"; worker: "main" | "orchestrator"; env: "production" | "preview" }
	| { kind: "live"; script: LiveScript; account_id?: string };

const parse_args = (argv: readonly string[]): Result<Command, string> => {
	const verb = argv.at(0);
	const rest = argv.slice(1);
	if (verb === "preflight") {
		let worker: "main" | "orchestrator" | undefined;
		let env: "production" | "preview" | undefined;
		for (let i = 0; i < rest.length; i += 1) {
			const value = rest.at(i + 1);
			if (rest[i] === "--worker") {
				if (value !== "main" && value !== "orchestrator") return err("--worker must be main|orchestrator");
				worker = value;
				i += 1;
				continue;
			}
			if (rest[i] === "--env") {
				if (value !== "production" && value !== "preview") return err("--env must be production|preview");
				env = value;
				i += 1;
				continue;
			}
			return err(`unknown argument: ${rest[i]}\n${usage}`);
		}
		if (worker === undefined || env === undefined) return err(`preflight needs --worker and --env\n${usage}`);
		if (worker === "orchestrator" && env !== "production")
			return err("the orchestrator is a production singleton — only --env production is valid");
		return ok({ kind: "preflight", worker, env });
	}
	if (verb === "live") {
		let script: LiveScript | undefined;
		let account_id: string | undefined;
		for (let i = 0; i < rest.length; i += 1) {
			const value = rest.at(i + 1);
			if (rest[i] === "--script") {
				if (value !== "devpad-unified" && value !== "devpad-unified-preview" && value !== "devpad-pipelines")
					return err("--script must be devpad-unified|devpad-unified-preview|devpad-pipelines");
				script = value;
				i += 1;
				continue;
			}
			if (rest[i] === "--account") {
				if (value === undefined) return err("--account requires a value");
				account_id = value;
				i += 1;
				continue;
			}
			return err(`unknown argument: ${rest[i]}\n${usage}`);
		}
		if (script === undefined) return err(`live needs --script\n${usage}`);
		return ok({ kind: "live", script, account_id });
	}
	return err(`unknown verb: ${verb ?? "(none)"}\n${usage}`);
};

const write_line = (line: string): void => {
	process.stdout.write(`${line}\n`);
};

type PrintableReport = {
	violations: Violation[];
	declared?: string[];
	live_bindings?: string[];
	secrets_required?: string[];
	secrets_forbidden?: string[];
	extra_names?: string[];
};

const print_report = (prefix: string, report: PrintableReport): number => {
	for (const violation of report.violations)
		write_line(`FAIL ${violation.rule} ${violation.name}: ${violation.message}`);
	for (const name of report.secrets_required ?? [])
		write_line(
			`MUST-EXIST-AT-DEPLOY ${name} (secret — verify via \`wrangler secret list\` at deploy time; not statically checkable)`,
		);
	for (const name of report.secrets_forbidden ?? [])
		write_line(`MUST-NOT-EXIST ${name} (secret forbidden on this environment by design)`);
	for (const name of report.extra_names ?? [])
		write_line(`EXTRA ${name} (bound live but not in the schema — informational)`);
	const failures = report.violations.length;
	const checked = report.declared?.length ?? report.live_bindings?.length ?? 0;
	const noun = report.declared !== undefined ? "declared names" : "live bindings";
	write_line(
		failures > 0
			? `${prefix}: ${String(failures)} violation(s) (${String(checked)} ${noun} in scope)`
			: `${prefix}: clean (${String(checked)} ${noun} checked against the schema)`,
	);
	return failures;
};

const report_or_exit = (result: Result<PreflightReport, PreflightError>, prefix: string): number => {
	if (!result.ok) {
		process.stderr.write(`config-contract: ${result.error.kind}: ${result.error.message}\n`);
		return 2;
	}
	return print_report(prefix, result.value);
};

const run_preflight = (command: Extract<Command, { kind: "preflight" }>): number => {
	if (command.worker === "orchestrator") {
		const result = preflight({
			worker: "orchestrator",
			env: "production",
			infra_source: readFileSync(ORCHESTRATOR_INFRA, "utf8"),
		});
		return report_or_exit(result, "config-contract preflight orchestrator production");
	}
	const result = preflight({
		worker: "main",
		env: command.env,
		wrangler_toml: readFileSync(WRANGLER_TOML, "utf8"),
	});
	return report_or_exit(result, `config-contract preflight main ${command.env}`);
};

const run_live = async (command: Extract<Command, { kind: "live" }>): Promise<number> => {
	const token = process.env.CLOUDFLARE_API_TOKEN ?? process.env.CF_API_TOKEN;
	if (token === undefined || token === "") {
		process.stderr.write(
			"config-contract: no CF API token — set CLOUDFLARE_API_TOKEN (CI) or CF_API_TOKEN (local .env)\n",
		);
		return 2;
	}
	const account_id = command.account_id ?? process.env.CF_ACCOUNT_ID ?? DEFAULT_ACCOUNT_ID;
	const result = await live_diff({
		script: command.script,
		env_schema_env: script_env(command.script),
		cf: { account_id, token },
	});
	if (!result.ok) {
		process.stderr.write(`config-contract: ${result.error.kind}: ${result.error.message}\n`);
		return 2;
	}
	return print_report(`config-contract live ${command.script} (${result.value.env})`, result.value);
};

export const run_cli = async (argv: readonly string[]): Promise<number> => {
	const command = parse_args(argv);
	if (!command.ok) {
		process.stderr.write(`config-contract: ${command.error}\n`);
		return 2;
	}
	if (command.value.kind === "live") return run_live(command.value);
	return run_preflight(command.value);
};

if (import.meta.main) {
	process.exitCode = await run_cli(process.argv.slice(2));
}
