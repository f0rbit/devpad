/**
 * @module tests/e2e/fixtures/pipeline-ids
 *
 * Fixed fixture ids for the pipelines E2E suite, in a module with NO runtime
 * imports (crucially, no `bun:sqlite`). Specs run under Playwright's node-shebang
 * bin, which cannot load a `bun:` import; importing ids from here lets a spec
 * reference the seeded entities without dragging in the bun:sqlite seed stack.
 *
 * Single source of truth: `./pipelines.ts` (the bun-only seed module) re-exports
 * these, so the seed and the specs agree on every id.
 */

/**
 * The `X-Test-User: true` header maps to this id in the Astro middleware
 * (`apps/main/src/middleware.ts`). The fixture's project MUST be owned by it so
 * dashboard ownership checks pass under fake auth.
 */
export const E2E_USER_ID = "test-user-e2e" as const;
/**
 * Session id the Astro fake-auth middleware sets in test mode
 * (`locals.session = { id: "test-session" }`). The server API client forwards it
 * to the worker as `Cookie: auth_session=test-session`, and the worker validates
 * it against the `session` table — so the fixture MUST seed a matching row.
 */
export const E2E_SESSION_ID = "test-session" as const;
export const E2E_PROJECT_ID = "e2e-pipe-project" as const;
/**
 * A second project owned by the same fake user that has a project row but NO
 * `pipeline_package`. Used by the degradation spec for the no-package case.
 * NOTE (local scope): the page's `packages.list()` is an orchestrator route that
 * 404s locally for EVERY project, so this project degrades to the `pipeline-degraded`
 * banner rather than the true `pipeline-empty` state — the local 404 cannot
 * distinguish "no package" from "service down". See `pipelines-degraded.spec.ts`.
 */
export const E2E_PROJECT_NO_PKG = "e2e-pipe-no-pkg" as const;
export const E2E_PKG_ID = "pipeline-package_e2e" as const;
export const E2E_RUN_COMPLETED = "pipeline-run_e2e-completed" as const;
export const E2E_RUN_AWAITING = "pipeline-run_e2e-awaiting" as const;
/** The unconfirmed external run's ledger row: its production dispatch went out and CI never reported back. */
export const E2E_DISPATCH_ID = "pipeline-dispatch_e2e-ext-unconfirmed" as const;
export const E2E_TEMPLATE_ID = "pipeline-analysis-template_e2e" as const;

/**
 * External deploy mode (#155) fixtures: a third project with an
 * `external` package (deployed by CI; the orchestrator only holds the
 * manual staging→production gate) and runs targeting commits rather
 * than version sets.
 */
export const E2E_EXTERNAL_PROJECT_ID = "e2e-pipe-external" as const;
export const E2E_PKG_EXTERNAL_ID = "pipeline-package_e2e-external" as const;
export const E2E_RUN_EXT_AWAITING = "pipeline-run_e2e-ext-awaiting" as const;
export const E2E_RUN_EXT_UNCONFIRMED = "pipeline-run_e2e-ext-unconfirmed" as const;
/** An older external run that the awaiting one superseded (same package + stage, replaced while both waited). */
export const E2E_RUN_EXT_SUPERSEDED = "pipeline-run_e2e-ext-superseded" as const;
export const E2E_COMMIT_SHA = "1111111111111111111111111111111111111111" as const;
/** The superseded run's own commit (it replaced a different push than the awaiting run). */
export const E2E_COMMIT_SHA_SUPERSEDED = "2222222222222222222222222222222222222222" as const;

/**
 * The gate's TARGET stage (`staging→atomic-prod`). A run waiting at a gate has
 * `current_stage: "staging"` — the stage the gate LEAVES (the state machine
 * persists the just-deployed stage) — so this names where the run is going,
 * never where the row sits. Same shape for the external gate: the production
 * gate wait seeds `current_stage: "staging"` too.
 */
export const E2E_AWAITING_STAGE = "atomic-prod" as const;
