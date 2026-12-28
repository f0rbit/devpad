/**
 * workerd runtime harness (verification-hardening phase 4, task 4.1).
 *
 * Boots the BUILT devpad Workers inside workerd via Miniflare's programmatic
 * API, on a throwaway local D1 migrated with the deploy workflows' own
 * command, so tests observe the classes of failure the bun fakes cannot
 * model: D1's FK enforcement, the request IoContext cancelling unowned work,
 * the bundle actually loading.
 *
 * - main          → `dist/_worker.js` (`bun run build:worker`), loaded by path.
 * - orchestrator  → `packages/pipelines/dist/worker/index.js`
 *                   (`bun run build:orchestrator`, alchemy-mirrored esbuild).
 * A missing bundle is a typed `bundle_missing` error — there is no source
 * fallback, by design.
 *
 * Bindings: each Worker's env schema (`worker_binding_specs` /
 * `pipeline_binding_specs`) is the checklist and a test profile below
 * supplies the value per binding. A required schema binding with no profile
 * entry (or a kind mismatch) fails the start with `profile_incomplete`, so a
 * new binding can't silently go unwired here. Upstream platform services are
 * bound to `fixtures/stub-upstreams.js`; every outbound `fetch` is captured
 * by the harness (recorded, answered 503 unless the caller passes `outbound`).
 */
import { Database as SqliteDatabase } from "bun:sqlite";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { err, ok, type Result, try_catch, try_catch_async } from "@f0rbit/corpus";
import {
	Miniflare,
	Response as MiniflareResponse,
	type Request as MiniflareRequest,
	type WorkerOptions,
} from "miniflare";
import { parse as parse_toml } from "smol-toml";
import { z } from "zod";
import { createD1Database } from "../../packages/schema/src/database/d1.js";
import type { Database } from "../../packages/schema/src/database/types.js";
import { ORCHESTRATOR_WORKER } from "../../packages/pipelines/worker-config";
import { pipeline_binding_specs } from "../../packages/pipelines/src/env-schema";
import { worker_binding_specs } from "../../packages/worker/src/env-schema";

export const ROOT = resolve(import.meta.dir, "../..");
const FIXTURES = join(import.meta.dir, "fixtures");
const STUB_WORKER = "stub-upstreams";
const SESSION_BRIDGE_WORKER = "session-bridge";
const PERSIST_PREFIX = "devpad-workerd-run-";
const CACHE_PREFIX = "devpad-workerd-cache-";

/**
 * Every tmp dir the harness creates is namespaced by pid + a random token on
 * top of mkdtemp's own suffix, so two concurrent runs (separate worktrees,
 * parallel suites) can never share a migrations template or bundle cache — and
 * a leak is attributable to the process that made it.
 */
const PROCESS_TOKEN = `${String(process.pid)}-${crypto.randomUUID().slice(0, 8)}-`;
const make_tmp_dir = (prefix: string): string => mkdtempSync(join(tmpdir(), `${prefix}${PROCESS_TOKEN}`));

export type WorkerName = "main" | "orchestrator";

export type HarnessError =
	| { kind: "bundle_missing"; worker: WorkerName | "fixture"; path: string; hint: string }
	| { kind: "config_invalid"; source: string; message: string }
	| { kind: "migrations_failed"; exit_code: number; output: string }
	| { kind: "migration_missing"; expected: string; applied: string[]; detail: string }
	| { kind: "bundle_stale"; worker: WorkerName; bundle: string; newer_source: string; hint: string }
	| { kind: "bundle_failed"; worker: WorkerName; exit_code: number; output: string }
	| { kind: "profile_incomplete"; worker: WorkerName; missing: string[]; mismatched: string[] }
	| { kind: "override_unknown"; worker: WorkerName; names: string[] }
	| { kind: "start_failed"; message: string }
	| { kind: "fixture_build_failed"; script: string; message: string }
	| { kind: "secret_seed_failed"; name: string; message: string };

export type RecordedRequest = { method: string; url: string; body: string };

export type OutboundHandler = (request: Request) => Response | Promise<Response>;

type MiniflareD1 = Awaited<ReturnType<Miniflare["getD1Database"]>>;

const is_connection_reset = (error: unknown): boolean => {
	if (!(error instanceof Error)) return false;
	const code = "code" in error ? error.code : undefined;
	return code === "ECONNRESET" || error.message.includes("ECONNRESET") || is_connection_reset(error.cause);
};

/**
 * Miniflare drives every uncached proxy-stub property read and first call
 * synchronously: `SynchronousFetcher` (miniflare/dist/src/index.js:92258) runs
 * the POST (`MF-Op-Sync`) in a worker thread on an undici `Pool` with default
 * keep-alive (:92216) that the harness cannot configure. After an idle gap
 * workerd can close a pooled socket just as the next call reuses it; undici
 * never retries a POST, so the call dies with ECONNRESET ~1ms in, before
 * workerd has read the request. Every D1 call here is one POST to a local
 * workerd, so re-issuing it once is the transport-level recovery the pool
 * lacks; a second reset (workerd really gone) propagates unchanged.
 *
 * Accepted risk (test-only): the error shape cannot say whether workerd had
 * already executed the statement, so a reset AFTER execution would apply a
 * write twice. The observed failures are all pre-read stale-socket resets, and
 * a double-applied insert fails loudly (UNIQUE/FK), never silently.
 */
const retry_reset = <T>(call: () => T): T => {
	const first = try_catch(call, (error) => error);
	if (first.ok) {
		const value = first.value;
		if (!(value instanceof Promise)) return value;
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- T is the Promise's own type
		return value.catch((error: unknown) => {
			if (!is_connection_reset(error)) throw error;
			return call();
		}) as T;
	}
	if (!is_connection_reset(first.error)) throw first.error;
	return call();
};

const RESETTABLE_CHAIN = new Set<PropertyKey>(["prepare", "bind"]);

const resilient = <T extends object>(target: T): T =>
	new Proxy(target, {
		get: (stub, key) => {
			const value: unknown = retry_reset((): unknown => Reflect.get(stub, key));
			if (typeof value !== "function") return value;
			return (...args: unknown[]) => {
				const result: unknown = retry_reset((): unknown => Reflect.apply(value, stub, args));
				return RESETTABLE_CHAIN.has(key) && typeof result === "object" && result !== null ? resilient(result) : result;
			};
		},
	});

export type WorkerdHandle = {
	/** Base URL of the booted Worker (`http://127.0.0.1:<port>/`). */
	url: string;
	/** The Worker's `DB` binding, driven from bun (real local D1, FKs on). */
	d1: MiniflareD1;
	/**
	 * The same binding as the unified drizzle `Database` — typed seeding and
	 * cleanup for callers whose tsconfig does not carry the Cloudflare types.
	 */
	drizzle: Database;
	/** Every outbound `fetch` the Worker made, in order. */
	outbound: () => readonly RecordedRequest[];
	/** The persist directory backing D1/R2/DO/queues — gone after `dispose`. */
	persist_dir: string;
	/** Fetch a fixture Worker bound via `services` (by script file name) directly from bun. */
	fetch_fixture: (script: string, path: string, init?: { method?: string; body?: string }) => Promise<FixtureResponse>;
	dispose: () => Promise<void>;
};

export type StartOptions = {
	worker: WorkerName;
	/** Override var/secret profile values (e.g. point PIPELINES_API_BASE at a Bun.serve stub). */
	overrides?: Readonly<Record<string, string>>;
	/** Answer the Worker's outbound fetches; requests are recorded either way. */
	outbound?: OutboundHandler;
	/** Listen on this port instead of a random one (the integration suite keeps its fixed `:3001`). */
	port?: number;
	/**
	 * Answer the main Worker's `PIPELINES_SESSIONS.introspect(input)` RPC from
	 * bun (via `fixtures/session-bridge.js`) instead of the always-inactive stub.
	 */
	session_introspector?: (input: unknown) => Promise<unknown>;
	/**
	 * Override every queue consumer's `max_batch_timeout` (seconds). The
	 * wrangler.toml value (30s) is kept by default; suites asserting on
	 * consumer side effects within seconds shorten it here.
	 */
	queue_batch_timeout_s?: number;
	/**
	 * Bind service bindings to a fixture Worker (`tests/runtime/fixtures/<script>`,
	 * `.js` or bundled `.ts`) instead of `stub-upstreams.js`. Keyed by binding
	 * name; the schema's entrypoint is kept. Drive the fixture with `fetch_fixture`.
	 */
	services?: Readonly<Partial<Record<string, string>>>;
};

/** Plain-data response from a fixture Worker (crosses the undici boundary as text). */
export type FixtureResponse = { status: number; body: string };

// ─── test profile ────────────────────────────────────────────────────

type ProfileBinding =
	| { kind: "var"; value: string }
	| { kind: "secret"; value: string }
	| { kind: "secrets_store"; value: string }
	| { kind: "d1" }
	| { kind: "r2"; bucket: string }
	| { kind: "queue"; queue: string }
	| { kind: "do"; class_name: string }
	| { kind: "service"; entrypoint?: string };

type Profile = Readonly<Partial<Record<string, ProfileBinding>>>;

/** Hosts the harness owns; outbound requests to them never leave the process. */
const harness_host = (name: string) => `http://${name}.harness.invalid`;

/**
 * Origins the main profile points its upstream vars at (`PULSE_API_BASE`,
 * `PIPELINES_API_BASE`) — an `outbound` handler matches on these to answer
 * or forward the Worker's upstream calls (e.g. to a booted orchestrator).
 */
export const HARNESS_ORIGINS = { pulse: harness_host("pulse"), pipelines: harness_host("pipelines") } as const;

/** The main profile's `API_URL` var — what `serverApiOrigin` yields inside the booted Worker. */
export const HARNESS_API_URL = "http://127.0.0.1";

/** Test-only constants (plan: "Miniflare test profile"). Not secrets. */
const STUB_SECRET = "workerd-harness-test-secret";

const main_profile = (toml: WranglerConfig): Profile => ({
	ENVIRONMENT: { kind: "var", value: "production" },
	API_URL: { kind: "var", value: HARNESS_API_URL },
	FRONTEND_URL: { kind: "var", value: "http://127.0.0.1" },
	PULSE_API_BASE: { kind: "var", value: harness_host("pulse") },
	DEVPAD_PROJECT_ID: { kind: "var", value: "project_workerd_harness" },
	PIPELINES_API_BASE: { kind: "var", value: harness_host("pipelines") },
	GITHUB_CLIENT_ID: { kind: "secret", value: STUB_SECRET },
	GITHUB_CLIENT_SECRET: { kind: "secret", value: STUB_SECRET },
	JWT_SECRET: { kind: "secret", value: STUB_SECRET },
	ENCRYPTION_KEY: { kind: "secret", value: STUB_SECRET },
	PULSE_INTERNAL_KEY: { kind: "secret", value: STUB_SECRET },
	PULSE_DEVPAD_INGEST_KEY: { kind: "secret", value: STUB_SECRET },
	PIPELINES_TOKEN: { kind: "secret", value: STUB_SECRET },
	PIPELINES_OPERATOR_IDS: { kind: "secret", value: "user_workerd_operator" },
	DB: { kind: "d1" },
	BLOG_CORPUS_BUCKET: { kind: "r2", bucket: bucket_of(toml, "BLOG_CORPUS_BUCKET") },
	MEDIA_CORPUS_BUCKET: { kind: "r2", bucket: bucket_of(toml, "MEDIA_CORPUS_BUCKET") },
	DOCS_CORPUS_BUCKET: { kind: "r2", bucket: bucket_of(toml, "DOCS_CORPUS_BUCKET") },
	HOOKS_QUEUE: { kind: "queue", queue: toml.queues.producers.find((p) => p.binding === "HOOKS_QUEUE")?.queue ?? "" },
	PIPELINES_SESSIONS: {
		kind: "service",
		entrypoint: toml.services.find((s) => s.binding === "PIPELINES_SESSIONS")?.entrypoint,
	},
});

const orchestrator_profile: Profile = {
	DB: { kind: "d1" },
	CORPUS_BUCKET: { kind: "r2", bucket: "devpad-corpus" },
	PIPELINE_RUNS: { kind: "do", class_name: ORCHESTRATOR_WORKER.durable_object_class },
	ANTHROPIC: { kind: "service" },
	PULSE: { kind: "service" },
	CLOUDFLARE: { kind: "service", entrypoint: "CloudflareVault" },
	GITHUB: { kind: "service", entrypoint: "GitHubVault" },
	ENVIRONMENT: { kind: "var", value: "production" },
	PIPELINES_OPERATOR_IDS: { kind: "var", value: "user_workerd_operator" },
	CF_ACCOUNT_ID: { kind: "var", value: "workerd-harness-account" },
	OIDC_EXPECTED_AUDIENCE: { kind: "var", value: harness_host("orchestrator") },
	CF_API_TOKEN: { kind: "secrets_store", value: STUB_SECRET },
	PIPELINES_TOKEN: { kind: "secrets_store", value: STUB_SECRET },
	OIDC_SESSION_SIGNING_KEY: { kind: "secrets_store", value: STUB_SECRET },
};

// ─── wrangler.toml (main worker IaC; D1 id + migrations dir shared with the orchestrator) ──

const wrangler_config_schema = z.object({
	name: z.string(),
	main: z.string(),
	compatibility_date: z.string(),
	compatibility_flags: z.array(z.string()).default([]),
	d1_databases: z.array(z.object({ binding: z.string(), database_id: z.string(), migrations_dir: z.string() })),
	r2_buckets: z.array(z.object({ binding: z.string(), bucket_name: z.string() })),
	queues: z.object({
		producers: z.array(z.object({ binding: z.string(), queue: z.string() })),
		consumers: z.array(
			z.object({
				queue: z.string(),
				max_batch_size: z.number().optional(),
				max_batch_timeout: z.number().optional(),
				max_retries: z.number().optional(),
			}),
		),
	}),
	services: z.array(z.object({ binding: z.string(), service: z.string(), entrypoint: z.string().optional() })),
});

type WranglerConfig = z.infer<typeof wrangler_config_schema>;

const bucket_of = (toml: WranglerConfig, binding: string): string =>
	toml.r2_buckets.find((b) => b.binding === binding)?.bucket_name ?? "";

const read_wrangler_config = (): Result<WranglerConfig, HarnessError> => {
	const source = join(ROOT, "wrangler.toml");
	const parsed = wrangler_config_schema.safeParse(parse_toml(readFileSync(source, "utf-8")));
	if (!parsed.success) return err({ kind: "config_invalid", source, message: parsed.error.message });
	return ok(parsed.data);
};

const db_config = (toml: WranglerConfig): Result<WranglerConfig["d1_databases"][number], HarnessError> => {
	const db = toml.d1_databases.find((d) => d.binding === "DB");
	if (db === undefined) return err({ kind: "config_invalid", source: "wrangler.toml", message: "no DB d1 binding" });
	return ok(db);
};

// ─── per-process cached wrangler steps ───────────────────────────────

type WranglerRun = { exit_code: number; output: string };

const run_wrangler = async (args: string[]): Promise<WranglerRun> => {
	const proc = Bun.spawn([join(ROOT, "node_modules/.bin/wrangler"), ...args], {
		cwd: ROOT,
		env: { ...process.env, CI: "1", NO_COLOR: "1" },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exit_code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { exit_code, output: `${stdout}${stderr}` };
};

const cached_dirs = new Map<string, Promise<Result<string, HarnessError>>>();

/**
 * Run a wrangler step once per test process into a fresh tmp dir. Removed by
 * `dispose_runtime_cache()` — call it from every suite file's `afterAll`.
 * There is deliberately no at-exit backstop: `bun test` exits without running
 * `exit`/`beforeExit` handlers (verified on bun 1.4.4), so an explicit dispose
 * is the only thing that frees these dirs.
 */
const cached_wrangler_dir = (
	key: string,
	args: (dir: string) => string[],
	on_failure: (run: WranglerRun) => HarnessError,
): Promise<Result<string, HarnessError>> => {
	const existing = cached_dirs.get(key);
	if (existing !== undefined) return existing;
	const created = (async (): Promise<Result<string, HarnessError>> => {
		const dir = make_tmp_dir(CACHE_PREFIX);
		const run = await run_wrangler(args(dir));
		if (run.exit_code !== 0) {
			rmSync(dir, { recursive: true, force: true });
			return err(on_failure(run));
		}
		return ok(dir);
	})();
	cached_dirs.set(key, created);
	return created;
};

/**
 * Migrations: `wrangler d1 migrations apply DB --local --persist-to <tmp>`
 * from the repo root against the real wrangler.toml (its `migrations_dir`) —
 * the deploy workflows run the same command with `--remote`. Applied once
 * per process into a template; each start copies it (~4s apply vs ~ms copy).
 */
const migrated_template = (): Promise<Result<string, HarnessError>> =>
	cached_wrangler_dir(
		"migrations",
		(dir) => ["d1", "migrations", "apply", "DB", "--local", "--persist-to", dir],
		(run) => ({ kind: "migrations_failed", exit_code: run.exit_code, output: run.output }),
	);

const journal_schema = z.object({ entries: z.array(z.object({ tag: z.string() })) });

/** The newest migration tag in the drizzle journal — what the template MUST have applied. */
const newest_migration = (migrations_dir: string): Result<string, HarnessError> => {
	const source = join(ROOT, migrations_dir, "meta", "_journal.json");
	const parsed = journal_schema.safeParse(JSON.parse(readFileSync(source, "utf-8")));
	if (!parsed.success) return err({ kind: "config_invalid", source, message: parsed.error.message });
	const newest = parsed.data.entries.at(-1);
	if (newest === undefined) return err({ kind: "config_invalid", source, message: "journal has no entries" });
	return ok(newest.tag);
};

const applied_migrations = (sqlite_path: string): string[] => {
	const sqlite = new SqliteDatabase(sqlite_path, { readonly: true });
	try {
		return sqlite
			.query<{ name: string }, []>("SELECT name FROM d1_migrations ORDER BY id")
			.all()
			.map((row) => row.name);
	} finally {
		sqlite.close();
	}
};

/**
 * A copied template must carry the newest journal migration in
 * `d1_migrations` — a partially-migrated (or wrong-tree) template would
 * otherwise surface as an unrelated "no column named X" deep inside a suite.
 */
export const assert_migrated = (persist_dir: string, expected: string): Result<null, HarnessError> => {
	const d1_dir = join(persist_dir, "v3", "d1", "miniflare-D1DatabaseObject");
	const files = existsSync(d1_dir) ? readdirSync(d1_dir).filter((f) => f.endsWith(".sqlite")) : [];
	const applied = try_catch(
		() => files.flatMap((f) => applied_migrations(join(d1_dir, f))),
		(error) => describe_error(error),
	);
	if (!applied.ok) return err({ kind: "migration_missing", expected, applied: [], detail: applied.error });
	if (applied.value.some((name) => name === expected || name === `${expected}.sql`)) return ok(null);
	return err({
		kind: "migration_missing",
		expected,
		applied: applied.value,
		detail: `${String(files.length)} sqlite file(s) in the copied template`,
	});
};

// ─── stale-bundle guard ──────────────────────────────────────────────

const SOURCE_DIRS: Record<WorkerName, string[]> = {
	main: ["apps/*/src", "packages/*/src"],
	orchestrator: ["packages/pipelines/src", "packages/core/src", "packages/schema/src"],
};

const is_source_file = (relative: string): boolean =>
	/\.(ts|tsx|js|jsx|astro|css)$/.test(relative) &&
	!/\.test\.[jt]sx?$/.test(relative) &&
	!relative.split("/").includes("__tests__");

const source_roots = (patterns: string[]): string[] =>
	patterns.flatMap((pattern) => [...new Bun.Glob(pattern).scanSync({ cwd: ROOT, onlyFiles: false })]);

/** The newest (by mtime) non-test source file feeding the bundle, or null when there is none. */
const newest_source = (worker: WorkerName): { path: string; mtime_ms: number } | null => {
	let newest: { path: string; mtime_ms: number } | null = null;
	for (const root of source_roots(SOURCE_DIRS[worker])) {
		const dir = join(ROOT, root);
		if (!statSync(dir).isDirectory()) continue;
		for (const relative of readdirSync(dir, { recursive: true, encoding: "utf-8" })) {
			if (!is_source_file(relative)) continue;
			const path = join(dir, relative);
			const mtime_ms = statSync(path).mtimeMs;
			if (newest === null || mtime_ms > newest.mtime_ms) newest = { path, mtime_ms };
		}
	}
	return newest;
};

const stale_bundle_check = (worker: WorkerName, bundle: string): Result<null, HarnessError> => {
	if (process.env.DEVPAD_ALLOW_STALE_BUNDLE === "1") return ok(null);
	const newest = newest_source(worker);
	if (newest === null || statSync(bundle).mtimeMs >= newest.mtime_ms) return ok(null);
	return err({
		kind: "bundle_stale",
		worker,
		bundle,
		newer_source: newest.path,
		hint: `${BUILD_HINT[worker]} (or set DEVPAD_ALLOW_STALE_BUNDLE=1 to run it anyway)`,
	});
};

/**
 * The main Worker's upload artifact: `wrangler deploy --dry-run --outdir`
 * over wrangler.toml's `main` (dist/_worker.js) — the exact esbuild pass the
 * deploy workflows' `wrangler deploy` performs before uploading. Loading the
 * raw multi-file dist/ instead is not what production runs (Astro's chunks
 * carry non-literal dynamic imports that only the bundle pass resolves).
 */
const main_upload_bundle = (): Promise<Result<string, HarnessError>> =>
	cached_wrangler_dir(
		"main-upload",
		(dir) => ["deploy", "--dry-run", "--outdir", dir],
		(run) => ({ kind: "bundle_failed", worker: "main", exit_code: run.exit_code, output: run.output }),
	);

// ─── fixture Workers bound in place of stub-upstreams ───────────────

type FixtureWorker = { name: string; script_path: string };

export const fixture_worker_name = (script: string): string => `fixture-${script.replace(/\.[jt]s$/, "")}`;

/**
 * A `.ts` fixture is bundled once per process (Bun.build, `cloudflare:*`
 * external, `source` condition so workspace imports resolve to src) into a
 * cached dir; a `.js` fixture is loaded as-is.
 */
const fixture_script_path = (script: string): Promise<Result<string, HarnessError>> => {
	const source = join(FIXTURES, script);
	if (!existsSync(source)) {
		return Promise.resolve(
			err({ kind: "bundle_missing", worker: "fixture", path: source, hint: "fixture script not found" }),
		);
	}
	if (!script.endsWith(".ts")) return Promise.resolve(ok(source));
	const key = `fixture:${script}`;
	const existing = cached_dirs.get(key);
	if (existing !== undefined) return existing.then((dir) => (dir.ok ? ok(join(dir.value, "index.js")) : dir));
	const created = (async (): Promise<Result<string, HarnessError>> => {
		const dir = make_tmp_dir(CACHE_PREFIX);
		const built = await try_catch_async(
			() =>
				Bun.build({
					entrypoints: [source],
					outdir: dir,
					naming: "index.js",
					target: "browser",
					format: "esm",
					conditions: ["source"],
					external: ["cloudflare:*"],
				}),
			describe_error,
		);
		const failure = !built.ok ? built.error : built.value.success ? null : built.value.logs.map(String).join("\n");
		if (failure !== null) {
			rmSync(dir, { recursive: true, force: true });
			return err({ kind: "fixture_build_failed", script, message: failure });
		}
		return ok(dir);
	})();
	cached_dirs.set(key, created);
	return created.then((dir) => (dir.ok ? ok(join(dir.value, "index.js")) : dir));
};

const resolve_fixture_workers = async (
	services: Readonly<Partial<Record<string, string>>>,
): Promise<Result<FixtureWorker[], HarnessError>> => {
	const scripts = [...new Set(Object.values(services).filter((s): s is string => s !== undefined))];
	const workers: FixtureWorker[] = [];
	for (const script of scripts) {
		const path = await fixture_script_path(script);
		if (!path.ok) return path;
		workers.push({ name: fixture_worker_name(script), script_path: path.value });
	}
	return ok(workers);
};

/**
 * Remove the per-process cached dirs now. Every suite file that starts a
 * Worker or fixture must call this from its own `afterAll`.
 */
export const dispose_runtime_cache = async (): Promise<void> => {
	const entries = [...cached_dirs.values()];
	cached_dirs.clear();
	for (const entry of await Promise.all(entries)) {
		if (entry.ok) rmSync(entry.value, { recursive: true, force: true });
	}
};

// ─── bindings from the env schema ────────────────────────────────────

type SpecKind = "var" | "secret" | "d1" | "r2" | "do" | "service" | "queue" | "secrets_store";
type Spec = { name: string; kind: SpecKind; requirement: "required" | "optional" | "forbidden" };

const specs_for = (worker: WorkerName): Spec[] =>
	worker === "main" ? worker_binding_specs("production") : pipeline_binding_specs();

type ResolvedBindings = { entries: [string, ProfileBinding][]; missing: string[]; mismatched: string[] };

const resolve_bindings = (specs: Spec[], profile: Profile): ResolvedBindings => {
	const resolved: ResolvedBindings = { entries: [], missing: [], mismatched: [] };
	for (const spec of specs) {
		if (spec.requirement === "forbidden") continue;
		const binding = profile[spec.name];
		if (binding === undefined) {
			if (spec.requirement === "required") resolved.missing.push(spec.name);
			continue;
		}
		if (binding.kind !== spec.kind) {
			resolved.mismatched.push(`${spec.name} (schema: ${spec.kind}, profile: ${binding.kind})`);
			continue;
		}
		resolved.entries.push([spec.name, binding]);
	}
	return resolved;
};

/**
 * Overrides for OPTIONAL var/secret bindings the profile leaves unset (e.g.
 * `GITHUB_APP_WEBHOOK_SECRET`) become bindings; any other unknown override is
 * a typed error rather than silently ignored.
 */
const unprofiled_overrides = (
	specs: Spec[],
	profile: Profile,
	overrides: Readonly<Record<string, string>>,
): Result<[string, ProfileBinding][], string[]> => {
	const entries: [string, ProfileBinding][] = [];
	const rejected: string[] = [];
	for (const [name, value] of Object.entries(overrides)) {
		if (profile[name] !== undefined) continue;
		const spec = specs.find((s) => s.name === name);
		if (spec?.requirement !== "optional" || (spec.kind !== "var" && spec.kind !== "secret")) {
			rejected.push(name);
			continue;
		}
		entries.push([name, { kind: spec.kind, value }]);
	}
	return rejected.length > 0 ? err(rejected) : ok(entries);
};

const apply_overrides = (binding: ProfileBinding, override: string | undefined): ProfileBinding => {
	if (override === undefined) return binding;
	if (binding.kind === "var" || binding.kind === "secret" || binding.kind === "secrets_store")
		return { ...binding, value: override };
	return binding;
};

type BindingOptions = Pick<
	WorkerOptions,
	| "bindings"
	| "d1Databases"
	| "r2Buckets"
	| "queueProducers"
	| "durableObjects"
	| "serviceBindings"
	| "secretsStoreSecrets"
>;

const SECRETS_STORE_ID = "workerd-harness-store";

const to_worker_options = (
	entries: [string, ProfileBinding][],
	database_id: string,
	service_workers: Readonly<Partial<Record<string, string>>> = {},
): BindingOptions => {
	const bindings: Record<string, string> = {};
	const d1: Record<string, string> = {};
	const r2: Record<string, string> = {};
	const queues: Record<string, string> = {};
	const durable_objects: Record<string, { className: string; useSQLite: boolean }> = {};
	const services: Record<string, { name: string; entrypoint?: string }> = {};
	const secrets: Record<string, { store_id: string; secret_name: string }> = {};
	for (const [name, binding] of entries) {
		if (binding.kind === "var" || binding.kind === "secret") bindings[name] = binding.value;
		if (binding.kind === "d1") d1[name] = database_id;
		if (binding.kind === "r2") r2[name] = binding.bucket;
		if (binding.kind === "queue") queues[name] = binding.queue;
		if (binding.kind === "do") durable_objects[name] = { className: binding.class_name, useSQLite: true };
		if (binding.kind === "service")
			services[name] = { name: service_workers[name] ?? STUB_WORKER, entrypoint: binding.entrypoint };
		if (binding.kind === "secrets_store") secrets[name] = { store_id: SECRETS_STORE_ID, secret_name: name };
	}
	return {
		bindings,
		d1Databases: d1,
		r2Buckets: r2,
		queueProducers: queues,
		durableObjects: durable_objects,
		serviceBindings: services,
		secretsStoreSecrets: secrets,
	};
};

// ─── boot ────────────────────────────────────────────────────────────

type WorkerTarget = {
	name: string;
	script_path: string;
	compatibility_date: string;
	compatibility_flags: string[];
	extra: Pick<WorkerOptions, "queueConsumers">;
};

const bundle_path = (worker: WorkerName, toml: WranglerConfig): string =>
	worker === "main" ? join(ROOT, toml.main) : join(ROOT, ORCHESTRATOR_WORKER.bundle_dir, "index.js");

const target_for = (
	worker: WorkerName,
	toml: WranglerConfig,
	queue_batch_timeout_s: number | undefined,
): WorkerTarget => {
	if (worker === "orchestrator") {
		return {
			name: ORCHESTRATOR_WORKER.name,
			script_path: bundle_path(worker, toml),
			compatibility_date: ORCHESTRATOR_WORKER.compatibilityDate,
			compatibility_flags: [...ORCHESTRATOR_WORKER.compatibilityFlags],
			extra: {},
		};
	}
	return {
		name: toml.name,
		script_path: bundle_path(worker, toml),
		compatibility_date: toml.compatibility_date,
		compatibility_flags: toml.compatibility_flags,
		extra: {
			queueConsumers: Object.fromEntries(
				toml.queues.consumers.map((c) => [
					c.queue,
					{
						maxBatchSize: c.max_batch_size,
						maxBatchTimeout: queue_batch_timeout_s ?? c.max_batch_timeout,
						maxRetries: c.max_retries,
					},
				]),
			),
		},
	};
};

const BUILD_HINT: Record<WorkerName, string> = {
	main: "run `bun run build:worker` first",
	orchestrator: "run `bun run build:orchestrator` first",
};

type Recorder = { requests: RecordedRequest[]; handler: (request: MiniflareRequest) => Promise<MiniflareResponse> };

/**
 * Default answer for outbound fetches: the harness-owned pulse host accepts
 * ingest (204, like pulse's `POST /e`) so request telemetry stays quiet;
 * everything else is refused — tests never reach the real network.
 */
const default_outbound = (url: string): MiniflareResponse => {
	if (new URL(url).origin === harness_host("pulse")) return new MiniflareResponse(null, { status: 204 });
	return MiniflareResponse.json({ error: "outbound fetch blocked by the workerd harness" }, { status: 503 });
};

/** Copy headers across the undici (Miniflare) ↔ runtime `Headers` boundary. */
const headers_of = (headers: { forEach(cb: (value: string, key: string) => void): void }): Record<string, string> => {
	const out: Record<string, string> = {};
	headers.forEach((value, key) => {
		out[key] = value;
	});
	return out;
};

const make_recorder = (outbound: OutboundHandler | undefined): Recorder => {
	const requests: RecordedRequest[] = [];
	const handler = async (request: MiniflareRequest): Promise<MiniflareResponse> => {
		const body = await request.text();
		requests.push({ method: request.method, url: request.url, body });
		if (outbound === undefined) return default_outbound(request.url);
		const answer = await outbound(
			new Request(request.url, {
				method: request.method,
				headers: headers_of(request.headers),
				body: body === "" ? undefined : body,
			}),
		);
		return new MiniflareResponse(await answer.arrayBuffer(), {
			status: answer.status,
			headers: headers_of(answer.headers),
		});
	};
	return { requests, handler };
};

const describe_error = (error: unknown): string => (error instanceof Error ? error.message : String(error));

type BootInput = {
	/** Newest migration tag from the journal; must be recorded in the copied template. */
	expected_migration: string;
	target: WorkerTarget;
	binding_options: BindingOptions;
	template_dir: string | null;
	recorder: Recorder;
	secrets: [string, string][];
	port?: number;
	session_introspector?: (input: unknown) => Promise<unknown>;
	fixtures?: FixtureWorker[];
};

type Booted = { mf: Miniflare; url: string; persist_dir: string };

/**
 * `fixtures/session-bridge.js` implements `PipelinesSessionEndpoint.introspect`
 * by POSTing its input to a bun-side `HOST` service binding — the caller's
 * introspector answers, so tests register sessions in-process exactly as on
 * the bun target.
 */
const session_bridge_workers = (input: BootInput): WorkerOptions[] => {
	const introspect = input.session_introspector;
	if (introspect === undefined) return [];
	return [
		{
			name: SESSION_BRIDGE_WORKER,
			modules: true,
			scriptPath: join(FIXTURES, "session-bridge.js"),
			compatibilityDate: input.target.compatibility_date,
			serviceBindings: {
				HOST: async (request: MiniflareRequest) => {
					const body: unknown = await request.json();
					return MiniflareResponse.json(await introspect(body));
				},
			},
		},
	];
};

const with_session_bridge = (options: BindingOptions, enabled: boolean): BindingOptions => {
	if (!enabled || options.serviceBindings?.PIPELINES_SESSIONS === undefined) return options;
	return {
		...options,
		serviceBindings: {
			...options.serviceBindings,
			PIPELINES_SESSIONS: { name: SESSION_BRIDGE_WORKER, entrypoint: "PipelinesSessionEndpoint" },
		},
	};
};

const cleanup = async (mf: Miniflare | null, persist_dir: string): Promise<void> => {
	if (mf !== null) {
		const disposed = await try_catch_async(() => mf.dispose(), describe_error);
		if (!disposed.ok) process.stderr.write(`workerd harness: dispose failed: ${disposed.error}\n`);
	}
	rmSync(persist_dir, { recursive: true, force: true });
};

const boot = async (input: BootInput): Promise<Result<Booted, HarnessError>> => {
	const persist_dir = make_tmp_dir(PERSIST_PREFIX);
	if (input.template_dir !== null) {
		cpSync(join(input.template_dir, "v3"), join(persist_dir, "v3"), { recursive: true });
		const migrated = assert_migrated(persist_dir, input.expected_migration);
		if (!migrated.ok) {
			await cleanup(null, persist_dir);
			return migrated;
		}
	}
	const mf_result = await try_catch_async(async () => {
		const mf = new Miniflare({
			host: "127.0.0.1",
			port: input.port ?? 0,
			defaultPersistRoot: join(persist_dir, "v3"),
			d1Persist: join(persist_dir, "v3", "d1"),
			workers: [
				{
					name: input.target.name,
					// The module list is given explicitly — exactly what wrangler
					// uploads (one ESM module) — instead of `scriptPath` + import
					// scanning, which rejects the bundle's non-literal `import()`
					// that the platform itself accepts.
					modulesRoot: dirname(input.target.script_path),
					modules: [{ type: "ESModule", path: input.target.script_path }],
					compatibilityDate: input.target.compatibility_date,
					compatibilityFlags: input.target.compatibility_flags,
					outboundService: input.recorder.handler,
					...input.target.extra,
					...input.binding_options,
				},
				{
					name: STUB_WORKER,
					modules: true,
					// Module names are relative to modulesRoot (default: cwd) — pin
					// it so the harness works from any cwd (e.g. packages/pipelines).
					modulesRoot: FIXTURES,
					scriptPath: join(FIXTURES, "stub-upstreams.js"),
					compatibilityDate: input.target.compatibility_date,
				},
				...session_bridge_workers(input),
				...(input.fixtures ?? []).map((fixture) => ({
					name: fixture.name,
					modulesRoot: dirname(fixture.script_path),
					modules: [{ type: "ESModule" as const, path: fixture.script_path }],
					compatibilityDate: input.target.compatibility_date,
					compatibilityFlags: input.target.compatibility_flags,
					// Fixtures get no network either: their outbound fetches are
					// recorded and answered exactly like the Worker's own.
					outboundService: input.recorder.handler,
				})),
			],
		});
		return mf;
	}, describe_error);
	if (!mf_result.ok) {
		await cleanup(null, persist_dir);
		return err({ kind: "start_failed", message: mf_result.error });
	}
	const mf = mf_result.value;
	const ready = await try_catch_async(() => mf.ready, describe_error);
	if (!ready.ok) {
		await cleanup(mf, persist_dir);
		return err({ kind: "start_failed", message: ready.error });
	}
	for (const [name, value] of input.secrets) {
		const seeded = await try_catch_async(async () => {
			const admin = (await mf.getSecretsStoreSecretAPI(name, input.target.name))();
			await admin.create(value);
		}, describe_error);
		if (!seeded.ok) {
			await cleanup(mf, persist_dir);
			return err({ kind: "secret_seed_failed", name, message: seeded.error });
		}
	}
	return ok({ mf, url: ready.value.href, persist_dir });
};

/**
 * Boot one built devpad Worker in workerd. Always `dispose()` the handle —
 * it stops workerd and deletes the persist directory.
 */
export const start_workerd = async (options: StartOptions): Promise<Result<WorkerdHandle, HarnessError>> => {
	const toml = read_wrangler_config();
	if (!toml.ok) return toml;
	const db = db_config(toml.value);
	if (!db.ok) return db;

	const target = target_for(options.worker, toml.value, options.queue_batch_timeout_s);
	if (!existsSync(target.script_path)) {
		return err({
			kind: "bundle_missing",
			worker: options.worker,
			path: target.script_path,
			hint: BUILD_HINT[options.worker],
		});
	}

	const stale = stale_bundle_check(options.worker, target.script_path);
	if (!stale.ok) return stale;
	const expected_migration = newest_migration(db.value.migrations_dir);
	if (!expected_migration.ok) return expected_migration;

	const profile = options.worker === "main" ? main_profile(toml.value) : orchestrator_profile;
	const services = options.services ?? {};
	const resolved = resolve_bindings(specs_for(options.worker), profile);
	// A `services` entry must name a service binding — a typo'd binding name
	// would otherwise silently leave the stub in place.
	for (const binding of Object.keys(services)) {
		if (!resolved.entries.some(([name, entry]) => name === binding && entry.kind === "service"))
			resolved.mismatched.push(`${binding} (services option: not a service binding)`);
	}
	if (resolved.missing.length > 0 || resolved.mismatched.length > 0) {
		return err({
			kind: "profile_incomplete",
			worker: options.worker,
			missing: resolved.missing,
			mismatched: resolved.mismatched,
		});
	}
	const overrides = options.overrides ?? {};
	const extra = unprofiled_overrides(specs_for(options.worker), profile, overrides);
	if (!extra.ok) {
		return err({ kind: "override_unknown", worker: options.worker, names: extra.error });
	}
	const entries = [
		...resolved.entries.map(([name, binding]): [string, ProfileBinding] => [
			name,
			apply_overrides(binding, overrides[name]),
		]),
		...extra.value,
	];
	const secrets = entries.flatMap(([name, binding]): [string, string][] =>
		binding.kind === "secrets_store" ? [[name, binding.value]] : [],
	);

	const [template, upload] = await Promise.all([
		migrated_template(),
		options.worker === "main" ? main_upload_bundle() : Promise.resolve(ok(null)),
	]);
	if (!template.ok) return template;
	if (!upload.ok) return upload;
	const loaded = upload.value === null ? target : { ...target, script_path: join(upload.value, "_worker.js") };

	const fixtures = await resolve_fixture_workers(services);
	if (!fixtures.ok) return fixtures;
	const service_workers = Object.fromEntries(
		Object.entries(services).flatMap(([binding, script]) =>
			script === undefined ? [] : [[binding, fixture_worker_name(script)]],
		),
	);

	const recorder = make_recorder(options.outbound);
	const booted = await boot({
		expected_migration: expected_migration.value,
		target: loaded,
		binding_options: with_session_bridge(
			to_worker_options(entries, db.value.database_id, service_workers),
			options.session_introspector !== undefined,
		),
		template_dir: template.value,
		recorder,
		secrets,
		port: options.port,
		session_introspector: options.session_introspector,
		fixtures: fixtures.value,
	});
	if (!booted.ok) return booted;
	const { mf, url, persist_dir } = booted.value;

	const d1 = await try_catch_async(() => mf.getD1Database("DB", target.name), describe_error);
	if (!d1.ok) {
		await cleanup(mf, persist_dir);
		return err({ kind: "start_failed", message: d1.error });
	}

	const guarded_d1 = resilient(d1.value);
	return ok({
		url,
		d1: guarded_d1,
		drizzle: createD1Database(guarded_d1),
		outbound: () => recorder.requests,
		persist_dir,
		fetch_fixture: async (script, path, init = {}) => {
			const worker = await mf.getWorker(fixture_worker_name(script));
			const res = await worker.fetch(new URL(path, harness_host("fixture")).href, {
				method: init.method ?? "GET",
				body: init.body,
			});
			return { status: res.status, body: await res.text() };
		},
		dispose: () => cleanup(mf, persist_dir),
	});
};

export type FixtureHandle = Omit<WorkerdHandle, "d1" | "drizzle" | "fetch_fixture">;

/**
 * Boot a tiny fixture Worker script (tests/runtime/fixtures/) in the SAME
 * runtime configuration as the main Worker (compat date/flags, outbound
 * capture, persist + dispose lifecycle) — for runtime-semantics probes that
 * are impractical to drive through the real bundle.
 */
export const start_fixture = async (
	script: string,
	options: { outbound?: OutboundHandler } = {},
): Promise<Result<FixtureHandle, HarnessError>> => {
	const toml = read_wrangler_config();
	if (!toml.ok) return toml;
	const script_path = join(FIXTURES, script);
	if (!existsSync(script_path)) {
		return err({ kind: "bundle_missing", worker: "fixture", path: script_path, hint: "fixture script not found" });
	}
	const recorder = make_recorder(options.outbound);
	const booted = await boot({
		expected_migration: "",
		target: {
			name: "fixture",
			script_path,
			compatibility_date: toml.value.compatibility_date,
			compatibility_flags: toml.value.compatibility_flags,
			extra: {},
		},
		binding_options: {},
		template_dir: null,
		recorder,
		secrets: [],
	});
	if (!booted.ok) return booted;
	const { mf, url, persist_dir } = booted.value;
	return ok({ url, outbound: () => recorder.requests, persist_dir, dispose: () => cleanup(mf, persist_dir) });
};

export const HARNESS_TMP_PREFIXES = { run: PERSIST_PREFIX, cache: CACHE_PREFIX } as const;
