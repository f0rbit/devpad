# Development Guidelines for devpad Codebase

THIS PROJECT IS CALLED "devpad" NOT "DevPad". PLEASE UTILISE CORRECT CAPITLISATION: "devpad"

Please don't be super agreeable with whatever I say - if you think there's an issue with my suggestions, push back & suggest better alternatives. I may be wrong upon occasion challenge me. But then once we've come to a decision - let's disagree & commit and move forward.

## Domain skills: MANDATORY loading

devpad is a task, project, blog and media platform: three Astro + SolidJS apps served by one Cloudflare Worker (`devpad-unified`), plus a separate pipelines orchestrator Worker, a CLI and an MCP server.

Detailed invariants live in repo skills under `.claude/skills/`, not in this file. If your task touches a row below, you MUST load the named skill with the skill tool BEFORE writing code, and read any reference file it points to for your area.

- Every spawn brief MUST carry a `Skills:` line naming the required skills. The subagent loads them first.
- Built-in agents such as `explore` and `general` may not see this table, so name the skills in their briefs too.
- Record new lessons in the matching skill. Add a line here only if it applies to nearly every task. Keep this file at 4,000 words or fewer; the gate checks it.

| Task touches                                                             | Code paths (not exhaustive)                                                                                                                                                                                                    | MUST load           |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------- |
| Pipelines orchestrator, runs, gates, grants, approvals, external deploys | `packages/{pipelines,pipeline-fakes}`, `packages/core/src/services/pipelines`, `packages/worker/src/routes/v1/pipelines*.ts`, `apps/main/src/components/solid/pipelines`, `apps/main/src/pages/project/[project_id]/pipeline*` | `pipelines`         |
| Deploys, bindings, Worker config, smoke/check                            | `packages/pipelines/infra.ts`, `wrangler.toml`, `packages/{worker,pipelines}/src/env-schema.ts`, `.github/workflows`, `scripts/{deploy-orchestrator,smoke,check,config-contract}.ts`                                           | `cloudflare-deploy` |
| Schema, migrations, queries, JSON columns                                | `packages/schema/src/database`, `packages/schema/src/validation.ts`, `packages/core/src/services/batch.ts`, any `inArray`                                                                                                      | `database`          |
| Analytics, logs, pulse events                                            | `packages/worker/src/routes/v1/pulse.ts`, `packages/worker/src/lib/log.ts`, `packages/schema/src/pulse`, `apps/main/src/lib/pulse.ts`, `apps/main/src/components/solid/pulse`                                                  | `pulse`             |
| Media timeline, GitHub activity sync, media OAuth                        | `packages/core/src/services/media`, `packages/worker/src/routes/v1/media`, `apps/media`                                                                                                                                        | `media-timeline`    |
| Tasks, links, completion, hooks, milestones, goals, provenance           | `packages/core/src/services/{graph,hooks}`, `packages/core/src/services/{tasks,milestones,goals,scanning,action}.ts`                                                                                                           | `task-graph`        |
| Documents, annotations, signoffs, "Waiting on you"                       | `packages/core/src/services/docs`, `apps/main/src/components/solid/review`                                                                                                                                                     | `docs-signoffs`     |
| Project home, canvas, outline, lenses                                    | `apps/main/src/components/solid/{canvas,outline,lenses}`, `apps/main/src/pages/project/[project_id]/index.astro`                                                                                                               | `project-home`      |
| Any page, component or stylesheet                                        | `apps/*/src/**/*.{astro,tsx,css}`, `packages/core/src/ui`, `tests/census`                                                                                                                                                      | `ui-css`            |
| Writing or debugging tests                                               | `tests/`, `packages/pipelines/__tests__/workerd`, `playwright.config.ts`                                                                                                                                                       | `testing-harness`   |
| Lint, tsconfig, dependencies, package exports                            | `eslint.config.ts`, `.oxlintrc.json`, `.oxfmtrc.json`, `tsconfig.json`, `bunfig.toml`, `package.json`                                                                                                                          | `lint-setup`        |
| CLI, MCP, npm publishing, scaffolder templates                           | `packages/{cli,mcp,pipeline-templates}`, `packages/api/src/tools.ts`                                                                                                                                                           | `cli-scaffolder`    |
| Inbox, GitHub App mirror, file-upstream, daemon, opencode plugin         | `packages/core/src/services/{github,inbox}`, `packages/schema/src/inbox`, `packages/cli/src/{inbox,opencode}`, `packages/worker/src/routes/v1/issues.ts`                                                                       | `inbox`             |

### Tripwires

One line per trap that ships broken code when missed. The named skill has the rest.

- **CRITICAL: D1 refuses more than 100 bound parameters per statement**, and bun:sqlite tests do not catch it. Every `inArray` goes through `batchedQuery`/`batched_write` or carries an `// inarray-small:` marker. (→ `database`)
- **NEVER hand-apply a D1 migration.** Edit the schema, generate, commit, and let the deploy workflow apply it. (→ `database`)
- **Hand-written migrations** need `--> statement-breakpoint` between statements and a journal `when` later than the previous entry, or they are silently skipped. (→ `database`)
- **`@devpad/schema` and `@devpad/api` resolve to `dist/` at runtime.** Run `bun run build:api` after editing them, before running tests. (→ `database`)
- **CRITICAL: `@f0rbit/ui` layout modifiers do nothing alone.** Write `class="row row-sm"`, never `class="row-sm"`; the same applies to `stack`. (→ `ui-css`)
- **CRITICAL: a package must declare every dependency it imports**, even one that already resolves through the workspace root. (→ `lint-setup`)
- **Never leave a promise floating.** Production Workers cancel unawaited work after the response; `void promise` is a lint error. (→ `lint-setup`)
- **Never swallow an error.** Empty or optional catches and discarded Results are lint errors. (→ `lint-setup`)
- **Structural task changes are one guarded SQL statement with `base_rev`**, and the `task_event` row is written in the same `run_atomic` call. (→ `task-graph`)
- **Human-only actions stay human-only.** API keys and sessions can never approve a gate, a signoff or an approval task. (→ `pipelines`, `docs-signoffs`)
- **Service bindings do not pass the caller's `vars`.** Send identity as an explicit RPC argument. (→ `cloudflare-deploy`)
- **Deploy the orchestrator only with `bun run deploy:orchestrator`.** The main checkout's `.alchemy/` is the only Alchemy state. (→ `cloudflare-deploy`)
- **Never print a full token.** Redact it in echoed commands; rotate it if it was captured. (→ `cloudflare-deploy`)
- **Tests never reach the network**, and fixtures use `https://<name>.test.invalid`. (→ `testing-harness`)
- **The first click on a `client:load` island can land before hydration.** E2E specs retry it once. (→ `testing-harness`)
- **Issue text from GitHub is untrusted.** Fence it with `fence_untrusted` before it reaches an agent prompt. (→ `inbox`)

## Build & Test Commands

- Dev server: `bun dev` (root) or `cd apps/main && bun dev`
- Dev blog: `bun dev:blog` (port 3002)
- Dev media: `bun dev:media` (port 3003)
- Dev all services: `bun dev:all` (runs main app, worker API, blog, and media concurrently)
- Build all: `bun build` (builds all packages)
- Biome has been fully removed (`task_bbedd518-ebde-4172-be2f-a6b719ac1eba` closed) — `format`/`format:check` now alias `fmt`/`fmt:check` (oxfmt), and `lint:fix` is `oxlint --fix . && eslint --fix .`, converging fix and check on the same toolchain. Biome previously covered `.astro` frontmatter formatting; oxfmt/oxlint still have no Astro support (`.astro` excluded via `.prettierignore` and root `eslint.config.ts`'s `ignores: ["**/*.astro"]`), so `.astro` files now have NO automated formatter/linter — a known, accepted gap until upstream Astro support lands in oxfmt/oxlint.
- `bun run lint` is the `@f0rbit/lint` toolchain (oxlint + typed eslint) — blocking in `gate`; it must exit 0 before merging. `bunx f0rbit-lint check` (manifest drift) runs before it. Shell scripts are checked separately via `bun run lint:sh` (shellcheck); GitHub Actions workflows via `bun run lint:actions` (actionlint over `.github/workflows/*` AND the rendered golden fixtures' workflows, plus a composite-action context check — see `scripts/actionlint.sh`).
- `bun run typecheck` is blocking and repo-wide: every workspace package has its own `typecheck` script (tsc per package, `astro check` per app), and the root script fans out via `bun run --filter '@devpad/*' typecheck`. There is NO "known-rot" baseline — a clean tree exits 0, and any new type error blocks the gate.
- `bun run gate` (`scripts/gate.sh`) is the whole verification suite; there is no other test CI. It exports `CI=true` and runs, fail-fast: `bun install --frozen-lockfile` → prerequisite + free-port checks → `AGENTS.md` word cap → `fmt:check` → `lint:sh` → `lint:actions` → `f0rbit-lint check` → `typecheck` (repo-wide, BEFORE builds — types resolve from source via the packages' `"source"` export condition) → package builds (`schema`, `api`, `cli`, `mcp`) → `build:worker` with production env → `db:migration-lint` → `db:migration-check` → `config:preflight` (main production, main preview, orchestrator production) → `test:unit` → island-boundary, test-port, UI ratchet and inArray checks → `test:scripts` → `test:census` → `test:integration` → the workerd suites and render crawl → `lint` → `census:check:run` → `e2e:ci` (on a fresh `database/test.db`). A new workspace with a `build` script must be added to the gate's build steps.
- `bun run gate:quick` checks one unit of work (no unified worker build, E2E or workerd suites; changed-file lint only). It is NOT the release gate. `bun run lint:files <paths>` lints just those files, errors only.
- **Gate prerequisites:** `shellcheck` and `actionlint` (`brew install shellcheck actionlint`), `lsof`, Playwright Chromium (`bunx playwright install chromium`). Test ports are per checkout (`tests/shared/ports.ts`), so worktrees can test side by side; the gate picks a free block and prints it.
- **CI and shipping:** nothing runs on pull requests. Push, run `~/.config/opencode/tools/ci signoff` (runs the gate from `.github/ci.json`, posts the `signoff` status, which is the only required check), then `bun run ship <pr#>`. The branch must contain the current `main` tip. `.github/workflows/nightly.yml` (rendered by `ci init --nightly`, never hand-edited) re-runs the gate on `main` when it has changed; `.github/actions/nightly-setup` installs what a clean runner lacks. Pushes to `main` only deploy and publish. No coverage report, Playwright report or census screenshots are uploaded by CI; run `bun run coverage`, or read `.playwright/` and `.census/` after a local gate.
- **Publish trigger:** `publish-packages.yml` runs on pushes to `main` touching `packages/{api,cli,mcp,schema}` (test files excluded) and on published releases. `core`, `pipeline-templates` and `pipeline-fakes` are bundled into the CLI but are NOT in the path filter, so a change only there ships with the next triggering publish.
- **Bun version:** pinned in `package.json`'s `packageManager` (the nightly render reads it) and literally in the deploy and publish workflows; change them together and re-run `ci init --nightly`.
- **Deploys** never cancel a run in progress (`concurrency` groups `deploy-staging` / `deploy-production`).
- `bun run db:migration-lint` (`scripts/migration-lint.ts`) lints the drizzle migration set (journal/file pairing, strictly-increasing `when`, `--> statement-breakpoint` coverage, `PRAGMA foreign_keys=OFF` ban, rebuild FK-parking heuristic, snapshot pairing) — see the `database` skill.
- Type check: `bun run typecheck` (never `cd apps/main && bun check` alone — that was the old non-blocking per-app path).
- Unit tests: `make unit` or `bun test unit`
- Integration tests: `make integration` (sequential) or `bun test integration/`
- Script tests: `bun run test:scripts` (`bun test scripts/` — config-contract, migration-lint, island-boundary)
- Single test: `bun test path/to/test.test.ts`
- Coverage: `make coverage` then `make coverage-stats`
- Database migrate: `cd apps/main && bun migrate`

### Deploy & verification verbs (verification-hardening phase 3)

- `bun run smoke --target main|preview|orchestrator` — deployed liveness (health + a few key surfaces). Needs NO identity — unauthenticated, read-only.
- `bun run check --target main|preview|orchestrator [--since <iso>]` — read-only deployed CONTRACT suite. Identity: in Actions, GitHub OIDC (`ACTIONS_ID_TOKEN_REQUEST_URL` → `POST /auth/github-oidc`, trust policy `f0rbit/devpad`, scope `check:read`); locally, `PIPELINES_TOKEN` env → admin `POST /auth/check-session`. `--since` bounds the exceptions window. Auth schemes differ per target: the orchestrator authenticates sessions as `Authorization: Bearer <jwt>`, while the main worker's check principal uses `Authorization: Session <token>`.
- `bun run config:preflight --worker main --env production|preview` / `--worker orchestrator --env production` — static IaC-vs-env-schema diff (no network).
- `bun run config:live --script devpad-unified|devpad-unified-preview|devpad-pipelines` — live CF-API binding diff. Needs a CF token: `CLOUDFLARE_API_TOKEN` (CI) or `CF_API_TOKEN` (local `.env`).
- `bun run deploy` — branch → staging; `bun run ship <pr#>` — CI poll → merge → deploy → smoke/check.
- `bun run deploy:orchestrator` — orchestrator singleton deploy + `config:live` + `smoke --target orchestrator` + `check --target orchestrator` (see the `cloudflare-deploy` skill).

### Dev Server Ports

| Service    | Port | Script           |
| ---------- | ---- | ---------------- |
| Main app   | 3000 | `bun dev`        |
| Worker API | 3001 | `bun dev:server` |
| Blog app   | 3002 | `bun dev:blog`   |
| Media app  | 3003 | `bun dev:media`  |

These are for `dev` only; tests and the gate use other ports.

## Code Style & Architecture

- Naming: snake_case (variables), camelCase (functions), PascalCase (classes/types)
- Use one-word names when possible: `getProjects()` -> `projects.get()`
- Prefer nested objects over complex function names in interfaces
- Pure functions & composition over classes/inheritance
- Avoid if/else - use early returns instead
- Avoid try/catch - use errors as values with union types
- Max 5 layers indentation - refactor deeper nesting into smaller functions
- Builder pattern over large constructors (with sane defaults)
- Import using aliases when beneficial
- No comments except for complex business logic

## Suggested Development Workflow

1. **Define**: Generate types/schema/interfaces, ask for confirmation
2. **Test**: Create integration tests for actual use cases (not unit tests)
3. **Plan**: Layout implementation strategy based on interfaces & tests
4. **Implement**: Execute plan, validate against tests for completion

## Framework Guidelines

- Frontend: Astro + SolidJS (functional components)
- Backend: Bun + TypeScript (strict mode)
- Database: SQLite + Drizzle ORM
- Testing: Integration tests log to `packages/worker/server.log` (use `DEBUG_LOGGING="true"` for stdout)

## Repository Structure & Key Files

```
devpad/
├── apps/
│   ├── main/src/                              # devpad Astro frontend
│   │   ├── components/solid/                  # SolidJS components
│   │   ├── pages/                             # Astro pages
│   │   ├── layouts/                           # Page layouts
│   │   └── utils/api-client.ts                # Frontend API client instance
│   ├── blog/                                  # Blog Astro frontend
│   └── media/                                 # Media timeline Astro frontend
├── packages/
│   ├── api/src/
│   │   ├── api-client.ts                      # Main API client with Result-wrapped operations
│   │   ├── request.ts                         # HTTP client implementation
│   │   └── result.ts                          # Result wrapper for error handling
│   ├── cli/                                   # CLI tool for devpad
│   ├── mcp/                                   # MCP server for AI tool integration
│   ├── core/src/
│   │   ├── ui/                                # Shared frontend (SolidJS components, CSS, middleware)
│   │   │   ├── index.ts                       # Barrel: DevpadHeader, DevpadFooter, DevpadLogo, DevpadAuth
│   │   │   ├── styles/globals.css             # Shared CSS (@imports @f0rbit/ui/styles)
│   │   │   └── middleware.ts                  # resolveAuth() shared auth middleware
│   │   ├── services/
│   │   │   ├── projects.ts                    # Project management logic
│   │   │   ├── tasks.ts                       # Task operations
│   │   │   ├── scanning.ts                    # Code scanning functionality
│   │   │   ├── milestones.ts                  # Milestone management
│   │   │   ├── goals.ts                       # Goal tracking
│   │   │   ├── blog/                          # Blog service layer
│   │   │   └── media/                         # Media timeline service layer
│   │   │       └── platforms/                 # Provider pattern for media platforms
│   │   └── auth/
│   │       ├── lucia.ts                       # Lucia auth setup
│   │       └── oauth.ts                       # OAuth providers
│   ├── schema/src/
│   │   ├── types.ts                           # All TypeScript types and database models
│   │   ├── validation.ts                      # Zod schemas for runtime validation
│   │   ├── blog/                              # Blog types and corpus integration
│   │   └── database/
│   │       ├── schema.ts                      # Drizzle database schema
│   │       ├── full-schema.ts                 # Merged schema (devpad + blog + media)
│   │       ├── types.ts                       # Unified Database type
│   │       ├── d1.ts                          # D1 database constructor (production)
│   │       ├── bun.ts                         # Bun SQLite database constructor (dev/test)
│   │       └── migrate.ts                     # Database migrations
│   └── worker/src/
│       ├── bindings.ts                        # AppConfig, OAuthSecrets, Bindings types
│       ├── dev.ts                             # Dev server entry point
│       ├── routes/
│       │   ├── v1/                            # Main API routes (directory)
│       │   │   ├── blog/                      # Blog API routes
│       │   │   └── media/                     # Media API routes
│       │   └── auth.ts                        # Authentication routes
│       └── middleware/
│           ├── auth.ts                        # Auth middleware
│           ├── config.ts                      # Config middleware (c.env -> typed config)
│           └── context.ts                     # Blog/media context middleware
├── tests/
│   ├── integration/                           # Integration test suites
│   │   └── setup.ts                           # Server lifecycle (lazy init, shared)
│   └── shared/
│       ├── base-integration-test.ts           # setupIntegration() helper
│       ├── cleanup-manager.ts                 # Test resource cleanup (dependency order)
│       └── test-utils.ts                      # Test utilities and helpers
├── Makefile                                   # Build and test commands
└── package.json                               # Root workspace config
```

Not shown above: `packages/pipelines` (orchestrator Worker), `packages/pipeline-fakes` (in-memory providers), `packages/pipeline-templates` (scaffolder), `packages/core/src/services/{graph,hooks,docs,github,inbox,pipelines}`, `tests/{e2e,runtime,render,census}`, `scripts/` (gate, checks, deploys), and `.claude/skills/` (domain skills).

## Worker Architecture

- Routes NEVER read `c.env` -- all config comes from `c.get("config")` and `c.get("oauth_secrets")`
- `AppConfig` and `OAuthSecrets` types defined in `packages/worker/src/bindings.ts`
- `configMiddleware` reads `c.env` (Cloudflare bindings) and maps to typed config -- this is the ONLY place `c.env` is read for config
- D1/R2 conversion (Cloudflare resources to Drizzle + corpus backends) happens at the worker edge only (`middleware/context.ts`, `index.ts` scheduled handler)
- `packages/core` never imports Cloudflare types -- it only sees `Database` and corpus `Backend`
- D1/R2 bindings are optional in the `Bindings` type -- dev/test don't provide them
- `createApi(options)` accepts injectable `db`, `config`, `oauth_secrets`, `blogContext`, `mediaContext` -- dev/test inject directly, production reads from `c.env`
- **The unified edge strips every inbound `X-Auth-*`, `X-Devpad-*` and `X-Test-User` header (`strip_internal_auth_headers`, `packages/worker/src/lib/strip-internal-headers.ts`) as the FIRST step of `createUnifiedWorker().fetch`, before `resolveAuth`.** Astro's `resolveAuth` (`packages/core/src/ui/middleware.ts`) trusts `X-Auth-User` blindly and is safe ONLY because of that strip + the edge re-setting it after a validated session (the early-return paths of the edge `resolveAuth` used to forward client headers intact: a forged `X-Auth-User` with no cookie became the victim's identity during SSR). Any NEW server-set trust header must use one of those prefixes (or be added to the strip list). `createUnifiedWorker(handlers, { open_db })` is the test seam for a real-session edge test (`__tests__/edge-auth.test.ts`). The strip deletes on a `new Request(request)` copy — Bun ignores an EMPTY `init.headers` in `new Request(req, { headers })` and keeps the original headers (the test caught a lone forged header surviving).

## Error Handling Patterns

- Core devpad services use `Result<T, ServiceError>` from `@f0rbit/corpus` with `ok()` and `err()`
- Blog services use `try_catch_async` from `@f0rbit/corpus` -- throws inside are caught by the wrapper and converted to Results (this is intentional, not a bug)
- Upsert operations use destructuring to exclude `id` field -- never use `delete` on the upsert object (destroys type safety)
- API client (`packages/api`) wraps all operations in `Result<T, ApiResultError>`

## Hono Gotchas

- **`c.req.url` and `c.req.method` are getters, not functions.** `c.req.url()` typechecks (`Function.prototype.toString` exists) but TypeErrors at runtime. Same with `method`. Phase 3 verification caught a real instance of this in the pulse proxy.

# Debugging

When running integration tests, logs will get piped to `packages/worker/server.log`, only read the logs if you're looking for errors.

In the case where you want logs in stdout, specify the exact test suite you want to run in the command using bun specifically rather than `make integration` & pass `DEBUG_LOGGING="true"` as an env variable to the function.
