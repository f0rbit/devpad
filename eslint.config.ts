import { define_lint_config } from "@f0rbit/lint";

// --- verification-hardening 2.3c: "the compiler can't be lied to" -----------
// Boundary scope for `as` + `no-unsafe-*` at error (plan task 2.3 (c)). Data
// crossing these files is parsed (Zod) or derived from its source of truth
// (typed columns, wire schemas in @devpad/schema/pipelines, pulse-client's
// LogLevel) — never asserted. Tests are excluded (`TEST_GLOBS`).
//   `as` AND `no-unsafe-*`: the orchestrator, its core services, the ApiClient,
//     the main-worker pipelines/pulse proxies, the MCP server, and the two
//     outbound-telemetry emitters (where incident 10 — `level as never` — lived).
//   `no-unsafe-*` only (additionally): every app's src.
const TEST_GLOBS = ["**/__tests__/**", "**/*.test.ts", "**/*.test.tsx", "tests/**", "**/tests/**"];

const BOUNDARY_FILES = [
	"packages/pipelines/src/**",
	"packages/core/src/services/pipelines/**",
	"packages/api/src/**",
	"packages/worker/src/routes/v1/pipelines.ts",
	"packages/worker/src/routes/v1/pipelines-dashboard.ts",
	"packages/worker/src/routes/v1/pulse.ts",
	"packages/worker/src/lib/log.ts",
	// phase 3 (task 3.1a) — the deployed-config boundary (validate_env) and
	// the check-principal stack (untrusted session tokens crossing the RPC).
	"packages/worker/src/env-schema.ts",
	"packages/worker/src/middleware/check-principal.ts",
	"packages/worker/src/lib/session-introspector.ts",
	// phase 3 (task 3.8a) — SSR forwards the `Authorization: Session` header
	// through these two; both sit on the trust-header path.
	"packages/core/src/ui/middleware.ts",
	"packages/core/src/ui/api-client.ts",
	"packages/mcp/src/**",
	"apps/main/src/lib/pulse.ts",
	"apps/main/src/components/solid/pipelines/**",
	"apps/main/src/utils/**",
	// The DB construction boundary: bun.ts carries the one sanctioned
	// `as unknown as Database` (disable-next-line with a reason); d1.ts needs none.
	"packages/schema/src/database/bun.ts",
	"packages/schema/src/database/d1.ts",
];

// Repo-wide (all non-test source) `no-restricted-syntax` selectors: `as never` /
// `as any` (and the angle-bracket forms) are how incident 10 shipped. `no-restricted-syntax`
// takes ONE options array per file, so sibling tasks that add selectors (2.3b's
// swallowed-catch ones, SWALLOWED_CATCH_SELECTORS) are spread into the same array, not a second object.
const NEVER_ANY_CAST_SELECTORS = [
	{
		selector: "TSAsExpression > TSNeverKeyword",
		message:
			"`as never` silences the compiler wholesale — derive the type from its source of truth or Zod-parse (see PULSE_LEVEL in packages/worker/src/lib/log.ts).",
	},
	{
		selector: "TSAsExpression > TSAnyKeyword",
		message: "`as any` silences the compiler wholesale — derive the type from its source of truth or Zod-parse.",
	},
	{
		selector: "TSTypeAssertion > TSNeverKeyword",
		message: "`<never>x` silences the compiler wholesale — derive the type from its source of truth or Zod-parse.",
	},
	{
		selector: "TSTypeAssertion > TSAnyKeyword",
		message: "`<any>x` silences the compiler wholesale — derive the type from its source of truth or Zod-parse.",
	},
];

// Raw-field value selectors (ui-system 5.3). A `value=` on a raw `<textarea>`/`<select>` in a
// hydrated Solid island renders as an attribute browsers ignore, and Solid skips the property
// write while hydrating, so the field shows empty. @f0rbit/ui >= 0.2.4's Textarea/Select handle
// it; use them. Same one-array rule: spread into the non-test block's `no-restricted-syntax`.
const RAW_FIELD_VALUE_SELECTORS = [
	{
		selector: 'JSXOpeningElement[name.name=/^(textarea|select)$/] > JSXAttribute[name.name="value"]',
		message:
			"`value=` on a raw <textarea>/<select> is lost on hydration — use @f0rbit/ui's Textarea/Select, which keep a bound value through SSR + hydration.",
	},
];

// Swallowed-error selectors (2.3b). Same rule as above: `no-restricted-syntax`
// takes ONE options array per file, so the non-test block at the end of this
// config spreads BOTH selector lists; test files only match the 2.3b block.
const SWALLOWED_CATCH_SELECTORS = [
	{
		selector: "CatchClause[param=null]",
		message:
			'catch without a binding discards the error -- bind it (`catch (error)`) and log through the sanctioned channel (worker: c.get("log"); core: createLogger; browser: @/lib/pulse log.error; scripts/CLI: stderr), or convert to try_catch/try_catch_async/pipe.try returning a Result.',
	},
	{
		selector: "CallExpression[callee.property.name='catch'] > ArrowFunctionExpression[params.length=0]",
		message:
			".catch(() => ...) discards the rejection -- accept the error and log through the sanctioned channel, or convert to a Result-returning helper.",
	},
	{
		selector: "CallExpression[callee.property.name='catch'] > FunctionExpression[params.length=0]",
		message:
			".catch(function () { ... }) discards the rejection -- accept the error and log through the sanctioned channel, or convert to a Result-returning helper.",
	},
];

export default define_lint_config({
	naming: "snake_case",
	tsconfig_root_dir: import.meta.dirname,
	// devpad writes extensionless relative imports throughout (Vite/Astro apps,
	// tsup-built packages) -- the ecosystem-standard bundler convention, not the
	// Node-ESM "every relative import needs .js" rule. See lint's own AGENTS.md
	// on the module_resolution option (added 0.1.4 specifically for this case).
	module_resolution: "bundler",
	overrides: [
		{
			// --- Floating-promise ban (verification-hardening 2.3a, incident #175) ---
			// The factory ships no-floating-promises at error with the default
			// `ignoreVoid: true`, which made `void somePromise()` a legal escape:
			// incident #175 was exactly that — a `void deps.do.fetch(...)` inside a
			// Worker request handler was CANCELLED by the runtime when the response
			// returned, stranding the run. Setting `ignoreVoid: false` makes every
			// `void <promise>` site an error: browser handlers must go through
			// `run_task()` (apps/*/src/lib/run-task.ts — awaits + reports rejections
			// to the app's logging channel), worker-side sites must `await` or hand
			// the promise to `ctx.waitUntil(...)`, and tests must `await`.
			// `no-misused-promises` is restated at error alongside it (it is already
			// error-tier via strictTypeChecked; restated so this block is the single
			// self-contained statement of the "no fire-and-forget promises" policy).
			files: ["**/*.ts", "**/*.tsx", "**/*.mts", "**/*.cts"],
			rules: {
				"@typescript-eslint/no-floating-promises": ["error", { ignoreVoid: false }],
				"@typescript-eslint/no-misused-promises": "error",
			},
		},
		{
			// f0rbit/require-d1-wrapper (0.4.0) targets RPC-entrypoint callers that
			// must route through createD1Database before touching drizzle.
			// database/d1.ts IS that wrapper (create_d1_database's own definition --
			// the rule flags its own implementation); database/bun.ts and
			// migrate.ts use drizzle-orm/bun-sqlite (local dev/test DB), not D1 at
			// all -- the rule's "any drizzle-orm-prefixed source" matching is
			// over-broad. Same false-positive shape hit corpus/pulse in this same
			// rollout (see their eslint.config.ts overrides).
			// TODO(lint): scope the rule to drizzle-orm/d1 call sites only and
			// exempt the file defining createD1Database -- track upstream in
			// f0rbit/lint.
			files: [
				"packages/schema/src/database/d1.ts",
				"packages/schema/src/database/bun.ts",
				"packages/schema/src/database/migrate.ts",
			],
			rules: { "f0rbit/require-d1-wrapper": "off" },
		},
		{
			// --- Rule tiers (fix/lint-gate PR) ---
			// devpad is mid-migration from camelCase to snake_case naming (user
			// decision, phased separately -- see the lint-setup skill) and carries substantial
			// pre-toolchain debt in unsafe-* boundary typing, class-based provider
			// code, and raw try/catch/throw. None of these are "off" -- they stay
			// visible in CI/editor output at warn severity and graduate back to
			// error incrementally, package by package, as each is cleaned up.
			// Distribution was checked before tiering (post-bump/post-flip survey,
			// PR body): every rule below hits 6+ top-level packages/apps roughly
			// evenly (tests/, core, worker, cli, api, mcp, pipelines*, apps/*) --
			// none is concentrated enough to scope narrower than repo-wide.
			//   - naming-convention: tracked by devpad task
			//     task_77589418-c5e0-4f8f-8864-713d5199085f
			//   - no-unsafe-{assignment,member-access,argument,call,return} +
			//     functional/no-this-expressions + functional/no-classes: tracked by
			//     task_77589418-c5e0-4f8f-8864-713d5199085f. verification-hardening
			//     2.3c graduated the five `no-unsafe-*` to ERROR for the boundary scope
			//     (BOUNDARY_FILES + apps/*/src, see the blocks at the END of this
			//     file); they stay warn everywhere else.
			//   - functional/no-throw-statements + no-try-statements: this family
			//     wasn't in the original wiring-PR's top-5 list (dominated at the
			//     time by naming-convention/unsafe-*) but the post-bump survey found
			//     it at 327+243 -- a real architectural migration to Result
			//     combinators, not a mechanical fix. Tracked by
			//     task_77589418-c5e0-4f8f-8864-713d5199085f
			// f0rbit/must-use-result is deliberately NOT here -- it stays error and
			// every baseline violation was fixed in this PR (real discarded-Result
			// bugs, not a style debt bucket).
			// --- @f0rbit/lint 0.1.5 -> 0.3.0 rollout (chore/lint-030) ---
			// f0rbit/no-ambient-effects and f0rbit/prefer-pipe ship warn-tier by
			// factory default in 0.2.0/0.3.0 -- no override needed here to SET the
			// tier, they're already warn. Appended to this SAME graduation
			// mechanism (real devpad tasks, not a new ad-hoc list):
			//   - f0rbit/no-ambient-effects (236 baseline hits): graduates to error
			//     once packages designate clock/rng provider modules via
			//     ambient_effect_files (pulse phase-3 precedent). Tracked by
			//     task_77589418-c5e0-4f8f-8864-713d5199085f
			//   - f0rbit/prefer-pipe (15 baseline hits): needs manual per-site
			//     pipe() composition, not mechanical. Tracked by
			//     task_77589418-c5e0-4f8f-8864-713d5199085f
			// f0rbit/require-schema-at-boundary, no-console, and
			// consistent-type-definitions (0.2.0/0.3.0 error-tier additions) were
			// fixed for real in this rollout -- no override, no exceptions beyond
			// the scoped ones below (env.d.ts, CLI output modules, etc.).
			// `files` must be scoped to ts_files: an unscoped rules-only override
			// applies to every file the flat config sees (including plain .js
			// scripts), and those never get the @typescript-eslint plugin
			// registered (that only happens inside the ts_files-scoped typed
			// family) -- ESLint errors "could not find plugin" without this.
			files: ["**/*.ts", "**/*.tsx", "**/*.mts", "**/*.cts"],
			rules: {
				"@typescript-eslint/naming-convention": "warn",
				"@typescript-eslint/no-unsafe-assignment": "warn",
				"@typescript-eslint/no-unsafe-member-access": "warn",
				"@typescript-eslint/no-unsafe-argument": "warn",
				"@typescript-eslint/no-unsafe-call": "warn",
				"@typescript-eslint/no-unsafe-return": "warn",
				"functional/no-this-expressions": "warn",
				"functional/no-classes": "warn",
				"functional/no-throw-statements": "warn",
				"functional/no-try-statements": "warn",
			},
		},
		{
			// --- Swallowed-error escapes (verification-hardening 2.3b, incident 2) ---
			// A `catch { return null }` hid a JSON.parse failure and the run-detail
			// Approve button never rendered (the #157-class silent-degradation
			// incident). Three rules close every swallow shape:
			//   1. optional catch binding (`catch {`) -- the error vanishes with no
			//      way to log it;
			//   2. zero-param `.catch(() => ...)` -- the same discard on the promise
			//      path;
			//   3. no-unused-vars with caughtErrors:"all" -- `catch (e) {}` that
			//      binds but ignores `e` is the same swallow one step removed.
			// Every site must route the error through a sanctioned channel (worker:
			// `c.get("log")`; core: `createLogger`; browser: `@/lib/pulse`
			// `log.error`; scripts + CLI: stderr) AND degrade exactly as before but
			// visibly, or convert to `try_catch`/`try_catch_async`/`pipe.try` from
			// @f0rbit/corpus returning a Result. A `_`-prefixed binding stays the
			// sanctioned deliberate-discard escape for the rare site that truly has
			// nothing to do with the error.
			// No conflict with the functional/no-try-statements warn tier: that
			// rule stays warn (the try/catch -> Result migration is tracked
			// separately by task_90024e9a), and these rules only make an EXISTING
			// catch's error visible -- they never force a new try/catch.
			files: ["**/*.ts", "**/*.tsx", "**/*.mts", "**/*.cts"],
			rules: {
				"no-restricted-syntax": ["error", ...SWALLOWED_CATCH_SELECTORS],
				"@typescript-eslint/no-unused-vars": [
					"error",
					{
						argsIgnorePattern: "^_",
						varsIgnorePattern: "^_",
						caughtErrors: "all",
						caughtErrorsIgnorePattern: "^_",
					},
				],
			},
		},
		{
			// 2.3b companion: pipelines integration test fixtures now log
			// best-effort fixture-cleanup failures instead of discarding them;
			// test-diagnostic console output is the sanctioned channel here.
			files: ["packages/pipelines/__tests__/**"],
			rules: {
				"no-console": "off",
			},
		},
		{
			// 2.3b companion: apps/main's SSR middleware has no browser pulse
			// client, so its nav-history-cookie degradation logs through
			// console.error (the CF Workers Logs channel, island-boundary
			// precedent).
			files: ["apps/main/src/middleware.ts"],
			rules: {
				"no-console": "off",
			},
		},
		{
			// Golden fixtures are scaffolder OUTPUT snapshots asserted byte-for-byte by
			// packages/cli's tests -- each ships its own full lint toolchain wiring
			// (own eslint.config.ts/tsconfig.json). Linting them from the root would
			// double-lint against the wrong project graph.
			ignores: ["packages/cli/tests/golden/**"],
		},
		{
			// Text fixtures for scripts/check-island-boundaries.test.ts -- parsed as
			// text by the checker, never compiled, and in no tsconfig.
			ignores: ["scripts/check-island-boundaries/fixtures/**"],
		},
		{
			// Alchemy deploy state (.alchemy/, .alchemy-quarantine/) and the timestamped
			// backups deploy:orchestrator leaves behind (.alchemy.bak-*) -- not source.
			ignores: [".alchemy*/**"],
		},
		{
			// Handlebars template stubs (*.hbs) for `devpad pipelines init` scaffolding.
			// The ts_files glob only matches real .ts/.tsx extensions so this is a
			// no-op in practice; listed explicitly so the scope boundary is documented.
			ignores: ["packages/pipeline-templates/src/scaffolder/templates/**"],
		},
		{
			// oxlint/typescript-eslint don't parse Astro -- apps/{main,blog,media}
			// pages stay out of scope for this toolchain until upstream Astro support
			// exists. The ts_files glob already excludes *.astro naturally (ESLint
			// flat config only applies rules to matched files); this entry documents
			// the boundary explicitly rather than relying on that being silent.
			ignores: ["**/*.astro"],
		},
		{
			// Known projectService coverage gaps -- these files aren't `include`d by
			// ANY tsconfig.json in the workspace, so typed linting hard-errors on them
			// ("was not found by the project service") rather than reporting content
			// violations. Pre-existing structural gaps, not something this wiring pass
			// fixes -- each needs a dedicated test/config tsconfig as follow-up work:
			//  - packages/api/tests/**  : packages/api/tsconfig.json excludes "tests"
			//    entirely (its rootDir: "./src" also means these can't just be added
			//    to the existing include -- they live outside rootDir).
			//  - packages/core/src/**/__tests__/** : packages/core/tsconfig.json
			//    excludes "**/*.test.ts" (~35 files, includes the pipelines domain
			//    suite -- the single biggest coverage gap found).
			//  - tests/e2e/** : Playwright specs/fixtures, no tsconfig exists for this
			//    directory at all (separate test runner from bun test).
			//  - packages/api/tsup.config.ts, packages/schema/drizzle.config.ts :
			//    single root-level config files outside their package's rootDir:
			//    "./src" -- adding them to `include` would trip a rootDir violation.
			// See the lint-setup skill and the wiring PR body survey.
			ignores: [
				"packages/api/tests/**",
				"packages/core/src/**/__tests__/**",
				"tests/e2e/**",
				"packages/api/tsup.config.ts",
				"packages/schema/drizzle.config.ts",
			],
		},
		{
			// PipelinesGrantsEndpoint and PipelinesSessionEndpoint (task 3.3) are
			// Cloudflare Worker RPC entrypoints other Workers bind to via
			// `services[].entrypoint` -- WorkerEntrypoint is Cloudflare's
			// mandated base class, no functional-style escape hatch. Same
			// precedent as the scaffolder template's src/index.ts override.
			files: ["packages/pipelines/src/grants-rpc-entrypoint.ts", "packages/pipelines/src/session-rpc-entrypoint.ts"],
			rules: {
				"functional/no-classes": "off",
				"functional/no-this-expressions": "off",
			},
		},
		{
			// PipelineRunDO is the Durable Object class wrangler binds to -- Cloudflare
			// mandates a class with a constructor(ctx, env) signature for DO bindings,
			// same class of platform-mandated exception as WorkerEntrypoint above.
			files: ["packages/pipelines/src/index.ts"],
			rules: {
				"functional/no-classes": "off",
				"functional/no-this-expressions": "off",
			},
		},
		{
			// The workerd harness's fake vault (verification-hardening 4.3) mirrors
			// vault's GitHubVault/CloudflareVault WorkerEntrypoint classes (same
			// platform-mandated exception as above) and reports contract
			// violations on stderr, the only channel a fixture Worker has.
			files: ["tests/runtime/fixtures/fake-vault.ts"],
			rules: {
				"functional/no-classes": "off",
				"functional/no-this-expressions": "off",
				"no-console": "off",
			},
		},
		{
			// ApiError extends Error so callers get correct `instanceof Error`
			// semantics -- same precedent as corpus's CoverageError (testing/cover.ts).
			files: ["packages/api/src/errors.ts"],
			rules: {
				"functional/no-classes": "off",
				"functional/no-this-expressions": "off",
			},
		},
		{
			// import-x's bundler-mode resolver (createNodeResolver) has no
			// tsconfig-paths awareness -- it can't resolve `@/*` alias specifiers
			// at all (see ~/dev/lint AGENTS.md gotcha on why the factory doesn't
			// ship eslint-import-resolver-typescript). Verified empirically: an
			// unresolvable `@/` specifier fails import-x/extensions BOTH with and
			// without an explicit extension, so no per-import fix exists -- only
			// these three apps' src/** trees use the `@/*` alias pervasively.
			// Real relative-import extension checking elsewhere is unaffected.
			files: ["apps/main/src/**", "apps/blog/src/**", "apps/media/src/**"],
			rules: {
				"import-x/extensions": "off",
			},
		},
		{
			// @modelcontextprotocol/sdk ships real Node-ESM with a mandatory `.js`
			// extension in its package exports map. Bundler mode's `pattern`
			// override applies "never" to `.js` unconditionally, including bare
			// package specifiers -- there's no per-import escape from the
			// generated pattern, so this one file (the only mcp-sdk import site)
			// gets a narrow exception rather than disabling the rule package-wide.
			files: ["packages/mcp/src/index.ts"],
			rules: {
				"import-x/extensions": "off",
			},
		},
		{
			// The MCP SDK's own JSDoc on `Server` says "Only use `Server` for
			// advanced use cases" (custom request handlers, dynamic tool list) --
			// exactly this file's usage (DevpadMCPServer wires up custom
			// ListTools/CallTool handlers). Migrating to `McpServer.registerTool`
			// is a real behavioral rewrite, not a mechanical fix -- deferred
			// rather than done blind during the fix/lint-gate lint pass.
			files: ["packages/mcp/src/index.ts"],
			rules: {
				"@typescript-eslint/no-deprecated": "off",
			},
		},
		{
			// expect_ok<T>(body): T is a test-only response-unwrapping cast helper
			// called with an explicit <T> at 20+ sites across this file. T only
			// appears in the return position structurally, which
			// no-unnecessary-type-parameters flags, but de-genericizing it would
			// push an `as T` to every call site -- strictly worse ergonomics for
			// identical type safety.
			files: ["packages/pipelines/__tests__/integration/orchestrator-routes.test.ts"],
			rules: {
				"@typescript-eslint/no-unnecessary-type-parameters": "off",
			},
		},
		{
			// env.d.ts files are ambient Astro/Vite declaration-merging targets
			// (`declare global { namespace App { interface Locals } } }`,
			// `interface ImportMetaEnv`). typescript-eslint's --fix for
			// consistent-type-definitions returns null on interfaces nested in
			// `declare global` (upstream #2707 -- can't safely rewrite ambient
			// merged declarations), so those three still error unless silenced
			// here. apps/main/src/env.d.ts uses `declare namespace App` without
			// the `declare global` wrapper, so the ambient-guard technically
			// doesn't catch it and --fix WOULD mechanically rewrite it to a type
			// alias -- but that risks breaking Astro's own Locals merge-target
			// contract without a compile error surfacing immediately. All three
			// are silenced consistently rather than relying on that asymmetry.
			files: ["**/env.d.ts"],
			rules: {
				"@typescript-eslint/consistent-type-definitions": "off",
			},
		},
		{
			// --- no-console overrides (@f0rbit/lint 0.2.0 wave) ---
			// packages/cli is a CLI: index.ts (bootstrap banner + top-level error
			// reporting), printer.ts (its own docstring: "Shared TTY-aware output
			// helpers"), commands/pipelines.ts (all user-facing command output),
			// and corpus-http-backend.ts (best-effort shadow-write warnings during
			// the corpus migration, logged and continued rather than failed) are
			// all genuine terminal UX, not application logging -- scoped to these
			// specific output modules, not the whole package.
			files: [
				"packages/cli/src/index.ts",
				"packages/cli/src/printer.ts",
				"packages/cli/src/output.ts",
				"packages/cli/src/commands/**",
				"packages/cli/src/corpus-http-backend.ts",
			],
			rules: {
				"no-console": "off",
			},
		},
		{
			// packages/cli's own tests: packages-commands.test.ts and
			// oidc-trust-cli.test.ts monkey-patch console.log/console.error to
			// capture CLI output into buffers for assertions (no-console flags
			// the property reads, not just the calls); scaffold-init-golden.test.ts
			// prints a confirmation when regenerating golden fixtures
			// (UPDATE_GOLDENS=1); compile-pipeline.test.ts prints the raw error
			// before an `expect(result.ok).toBe(true)` that would otherwise hide it.
			// All four are test-diagnostic output, not app logging debt.
			files: ["packages/cli/tests/**"],
			rules: {
				"no-console": "off",
			},
		},
		{
			// packages/core/src/utils/logger.ts is the createLogger() wrapper --
			// the sanctioned structured-logging channel call sites import instead
			// of calling console.* directly (see packages/core/src/services/media/**
			// for ~19 existing consumers, and the pipelines/grants.ts +
			// pipelines/gates/analysis.ts fixes in this same wave). The wrapper
			// itself is the one place console.* is legitimately called.
			files: ["packages/core/src/utils/logger.ts"],
			rules: {
				"no-console": "off",
			},
		},
		{
			// packages/schema/src/errors.ts's defaultLogger is the built-in
			// console-based implementation of the pluggable ErrorLogFn --
			// consumers override via configureErrorLogging() when they have a
			// real channel (see apps/media/src/utils/error-logger.ts below).
			files: ["packages/schema/src/errors.ts"],
			rules: {
				"no-console": "off",
			},
		},
		{
			// packages/api/src/request.ts's console.log calls are ApiClient's own
			// opt-in `debug` constructor option (gated behind `this.debug`), not
			// unconditional logging -- explicit opt-in debug tooling, not app
			// logging debt.
			files: ["packages/api/src/request.ts"],
			rules: {
				"no-console": "off",
			},
		},
		{
			// The orchestrator Worker's 5xx breadcrumbs (routes.ts `log_5xx`,
			// run-do.ts `log_5xx`) are single-line JSON written to console.error:
			// Workers Logs captures the console stream, and the pipelines package
			// has no logger wrapper. The bare wire code alone could not root-cause
			// the #155 approve failure, so this channel is deliberate, not debt.
			files: ["packages/pipelines/src/routes.ts", "packages/pipelines/src/run-do.ts"],
			rules: {
				"no-console": "off",
			},
		},
		{
			// packages/mcp/src/index.ts is a stdio MCP server -- stdout carries
			// JSON-RPC framing, so console.error (stderr) is the only place this
			// process can legitimately report its own status/errors. Permanent,
			// not debt.
			files: ["packages/mcp/src/index.ts"],
			rules: {
				"no-console": "off",
			},
		},
		{
			// packages/worker/src/index.ts's one remaining console.error is the
			// Astro-handler-threw catch in createUnifiedWorker's top-level fetch --
			// it runs outside any Hono request context (no `c.get("log")` available
			// there), so it's the only signal this crash gets short of wiring pulse
			// through the raw Worker fetch handler. packages/worker/src/local.ts's
			// console.error is a bun-native local-dev bootstrap check (fatal
			// config error before process.exit), the same class as a CLI startup
			// error, not a Cloudflare-deployed code path. packages/worker/src/dev.ts
			// (task A3.3) is the same class again -- its InMemoryDispatcher consumer
			// runs outside any Hono request context too, so a failed hook dispatch
			// during bun dev/tests has nowhere else to surface.
			files: ["packages/worker/src/index.ts", "packages/worker/src/local.ts", "packages/worker/src/dev.ts"],
			rules: {
				"no-console": "off",
			},
		},
		{
			// packages/cli/src/opencode is the opencode plugin: it runs inside
			// the TUI/server process, outside every devpad logging stack (no
			// pulse, no Hono context, no CLI printer) -- console.error is its
			// only diagnostic channel for degraded background work (state-file
			// rejections, failed deliveries, failed CLI acks).
			files: ["packages/cli/src/opencode/**"],
			rules: {
				"no-console": "off",
			},
		},
		{
			// scripts/build-unified.ts is a build script -- console.log/error is
			// its user-facing terminal progress output (`bun run build:worker`),
			// the same class as the CLI's output modules above.
			// packages/pipelines/scripts/pulse-roundtrip-check.ts (`bun run
			// pipelines:pulse-check`, #158) is the same class: a user-facing
			// ops check script whose stdout/stderr IS the report.
			// scripts/d1-migration-check.ts (`bun run db:migration-check`) and
			// scripts/deploy-orchestrator.ts (`bun run deploy:orchestrator`)
			// are the same class again -- local ops scripts whose stdout IS
			// their report (PASS/FAIL lines, deploy log path, verification
			// summary). phase 3 (tasks 3.2/3.7) adds scripts/smoke.ts,
			// scripts/check.ts, scripts/check-identity.ts (`bun run smoke` /
			// `check`) and scripts/config-contract.ts (`config:preflight` /
			// `config:live`) -- same class again: their stdout IS the report.
			files: [
				"scripts/build-unified.ts",
				"scripts/d1-migration-check.ts",
				"scripts/deploy-orchestrator.ts",
				"scripts/smoke.ts",
				"scripts/check.ts",
				"scripts/check-identity.ts",
				"scripts/config-contract.ts",
				"packages/pipelines/scripts/**",
			],
			rules: {
				"no-console": "off",
			},
		},
		{
			// tests/integration/**'s pre-existing "soft-skip" pattern: several
			// integration suites console.warn a diagnostic ("X endpoint not
			// implemented"/"X failed, status: ...") and return early instead of
			// hard-failing when a route isn't wired up yet in the local test
			// server. tests/shared/test-utils.ts's `log()` is the analogous
			// DEBUG_LOGGING-gated helper. Pre-existing test-diagnostics
			// convention, not application logging debt -- not migrated to avoid
			// changing which soft-skips are visible in default (non-DEBUG_LOGGING)
			// CI output.
			files: ["tests/integration/**", "tests/shared/test-utils.ts"],
			rules: {
				"no-console": "off",
			},
		},
		{
			// apps/main/src/lib/pulse.ts exports a browser `log` namespace
			// (mirrors packages/worker/src/lib/log.ts on the server side) --
			// components import `log.error`/`log.warning` from "@/lib/pulse"
			// instead of calling console.* directly (see update-diff.tsx,
			// tag-editor.tsx, task-status.ts, task-sorter.tsx, task-editor.tsx,
			// config-editor.tsx, task-card.tsx, goal-selector.tsx,
			// goal-quick-form.tsx in this same wave). No override needed for
			// apps/main -- every call site was migrated for real, with one
			// scoped exception: island-boundary.tsx.
			//
			// packages/core/src/ui/island-boundary.tsx (and buffer-html.ts, the
			// SSR buffering wrapper) is
			// the shared ErrorBoundary wrapper for the run-detail Solid
			// islands. Its report_island_error() runs in BOTH environments:
			// in the browser it reports to pulse via log.error, but during
			// SSR there is no browser pulse, and console.error is the channel
			// CF Workers Logs captures -- the observability path this
			// boundary exists for.
			//
			// apps/blog and apps/media have no equivalent client-side pulse
			// wiring yet, so their handful of `console.error("[Component] ...")`
			// catch-block logs and (for media) the ErrorLogFn default
			// implementation stay as scoped overrides until one gets built.
			files: [
				"apps/blog/src/components/post/project-selector.tsx",
				"apps/blog/src/components/post/post-editor.tsx",
				"apps/blog/src/components/category/categories-page.tsx",
				"apps/blog/src/components/settings/settings-page.tsx",
				"packages/core/src/ui/buffer-html.ts",
				"packages/core/src/ui/island-boundary.tsx",
				"apps/media/src/utils/error-logger.ts",
				"apps/media/src/components/solid/profile-selector.tsx",
				"apps/media/src/components/solid/profile-list.tsx",
				"apps/media/src/components/solid/PlatformSettings/you-tube-settings.tsx",
				"apps/media/src/components/solid/PlatformSettings/use-settings.ts",
				"apps/media/src/components/solid/PlatformSettings/devpad-settings.tsx",
				"apps/media/src/components/solid/PlatformSettings/bluesky-settings.tsx",
			],
			rules: {
				"no-console": "off",
			},
		},
		{
			// --- verification-hardening 2.3c (1/3): boundary scope -> `as` banned ---
			// `assertionStyle: "never"` bans every type assertion (`x as T`, `<T>x`);
			// `as const` is always legal (typescript-eslint exempts const assertions
			// from this rule in every mode). The rule-tier table above no longer
			// applies to these files for the rules below — they are error, not warn.
			// Genuine construction casts need an `eslint-disable-next-line ... -- <reason>`
			// (reportUnusedDisableDirectives is on). Today there are exactly two: the DB
			// construction cast in packages/schema/src/database/bun.ts and the single
			// generic HTTP-client return in packages/api/src/request.ts.
			files: BOUNDARY_FILES,
			ignores: TEST_GLOBS,
			rules: {
				"@typescript-eslint/consistent-type-assertions": ["error", { assertionStyle: "never" }],
			},
		},
		{
			// --- verification-hardening 2.3c (2/3): boundary scope -> no-unsafe-* at error ---
			// The five `no-unsafe-*` rules graduate from the warn tier (task_ed8646a5)
			// to error for the boundary files above PLUS every app's src (apps/*/src).
			// Everything outside this scope stays warn — see the tier table.
			files: [...BOUNDARY_FILES, "apps/*/src/**"],
			ignores: TEST_GLOBS,
			rules: {
				"@typescript-eslint/no-unsafe-assignment": "error",
				"@typescript-eslint/no-unsafe-member-access": "error",
				"@typescript-eslint/no-unsafe-argument": "error",
				"@typescript-eslint/no-unsafe-call": "error",
				"@typescript-eslint/no-unsafe-return": "error",
			},
		},
		{
			// --- ui-system 4.0: layering — core services never import core's UI layer ---
			// `packages/core/src/ui/**` (Solid components, Astro middleware, styles) sits ON
			// TOP of the services; a service importing it drags browser/JSX code into the
			// worker and the orchestrator bundles. Relative `../ui` hops and the
			// `@devpad/core/ui*` self-reference are both banned. PLUS (devpad-inbox 1.2,
			// AD-2): `services/github/app-token.ts` is the ONLY module touching the App
			// private key — inside services it is importable only from `app-provider.ts`
			// and its own tests (the allow block right below). A later object replaces
			// this rule's options per file, so the outside-services companion block
			// further down re-states the app-token ban for the rest of the tree.
			files: ["packages/core/src/services/**"],
			rules: {
				"no-restricted-imports": [
					"error",
					{
						patterns: [
							{
								regex: "^(\\.\\./)+ui(/|$)|^@devpad/core/ui(/|$)",
								message:
									"packages/core/src/services must not import packages/core/src/ui — move the shared code into services (or schema) and import it from the UI instead.",
							},
							{
								regex: "(^|/)app-token(\\.js|\\.ts)?$",
								message:
									"services/github/app-token is the only module that touches GITHUB_APP_PRIVATE_KEY — import it only from app-provider.ts (or its tests).",
							},
						],
					},
				],
			},
		},
		{
			// devpad-inbox (task 1.2, AD-2) — the app-token ALLOW block: the
			// provider (its only consumer), the module itself, and its tests. The
			// no-restricted-imports options are restated WITHOUT the app-token
			// pattern, keeping the ui-layering ban for app-provider.
			files: [
				"packages/core/src/services/github/app-provider.ts",
				"packages/core/src/services/github/app-token.ts",
				"packages/core/src/services/github/__tests__/**",
			],
			rules: {
				"no-restricted-imports": [
					"error",
					{
						patterns: [
							{
								regex: "^(\\.\\./)+ui(/|$)|^@devpad/core/ui(/|$)",
								message:
									"packages/core/src/services must not import packages/core/src/ui — move the shared code into services (or schema) and import it from the UI instead.",
							},
						],
					},
				],
			},
		},
		{
			// devpad-inbox (task 1.2, AD-2) — companion to the services blocks
			// above: OUTSIDE packages/core/src/services, nothing may import
			// app-token at all (the private-key module). app-provider.ts
			// re-exports the public types; import those instead.
			files: ["**/*.ts", "**/*.tsx", "**/*.mts", "**/*.cts"],
			ignores: [...TEST_GLOBS, "packages/core/src/services/**"],
			rules: {
				"no-restricted-imports": [
					"error",
					{
						patterns: [
							{
								regex: "(^|/)app-token(\\.js|\\.ts)?$|@devpad/core/services/github/app-token$",
								message:
									"services/github/app-token is the only module that touches GITHUB_APP_PRIVATE_KEY — import it only from app-provider.ts (or its tests).",
							},
						],
					},
				],
			},
		},
		{
			// The bare `lucide-solid` specifier resolves to a ~1,700-module barrel: one value
			// import of it made every SSR page under `astro dev` ~345ms instead of ~5ms (and
			// timed out e2e). Use per-icon paths (`lucide-solid/icons/x`). Type-only imports
			// are fine. Uses the typescript-eslint variant (it has `allowTypeImports`) under
			// its own rule name, so it never collides with the core `no-restricted-imports`
			// blocks above.
			files: ["apps/*/src/**", "packages/core/src/ui/**"],
			rules: {
				"@typescript-eslint/no-restricted-imports": [
					"error",
					{
						paths: [
							{
								name: "lucide-solid",
								allowTypeImports: true,
								message:
									'import icons per-icon: `import X from "lucide-solid/icons/x"` — the bare barrel makes SSR slow.',
							},
						],
					},
				],
			},
		},
		{
			// --- verification-hardening 2.3c (3/3): repo-wide `as never` / `as any` ban ---
			// All non-test source (tests keep their pre-existing fixtures casts; they are
			// tracked by task_ed8646a5). The ONE `no-restricted-syntax` array for these
			// files — add new selectors to NEVER_ANY_CAST_SELECTORS' array above, don't
			// append another config object (a later object REPLACES this rule's options).
			files: ["**/*.ts", "**/*.tsx", "**/*.mts", "**/*.cts"],
			ignores: TEST_GLOBS,
			rules: {
				"no-restricted-syntax": [
					"error",
					...NEVER_ANY_CAST_SELECTORS,
					...SWALLOWED_CATCH_SELECTORS,
					...RAW_FIELD_VALUE_SELECTORS,
				],
			},
		},
	],
});
