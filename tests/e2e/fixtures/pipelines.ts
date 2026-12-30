/**
 * @module tests/e2e/fixtures/pipelines
 *
 * Typed seed fixture for the pipelines Playwright suite. Opens the repo-root
 * `database/test.db` with the SAME drizzle helpers the worker dev server uses
 * (`createBunDatabase` / `migrateBunDatabase` from `@devpad/schema/database/bun`)
 * so the migrated schema matches exactly. Seeds — idempotently, via
 * delete-then-insert on FIXED ids — a user, a project, a pipeline_package, and
 * five pipeline_run rows (orchestrated completed + awaiting_approval, external
 * awaiting_approval + superseded + unconfirmed) with a realistic
 * `pipeline_stage_event` history each, plus one analysis_template, mirroring
 * the insert shapes in
 * `packages/worker/src/__tests__/pipelines-dashboard.test.ts` (`seed_baseline`)
 * and `packages/pipelines/__tests__/integration/helpers.ts`.
 *
 * The fixed ids are exported as constants so specs import them rather than
 * hardcoding strings (single source of truth).
 *
 * Determinism: all time-derived fields use FIXED ISO timestamps (no `Date.now()`),
 * so dashboard latency/counts are fully reproducible across runs.
 *
 * Lifecycle: `open_test_db` returns the raw `sqlite` handle alongside `db`;
 * callers MUST `sqlite.close()` once seeding is done. The worker server is the
 * live writer — we seed once with the handle closed to avoid SQLite
 * multi-writer contention.
 */

import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createBunDatabase, migrateBunDatabase } from "@devpad/schema/database/bun";
import {
	pipeline_analysis_template,
	pipeline_dispatch,
	pipeline_grant,
	pipeline_package,
	pipeline_run,
	pipeline_stage_event,
	project,
	session,
	type StageEventKind,
	user,
} from "@devpad/schema/database/schema";
import type { Database as DrizzleDatabase } from "@devpad/schema/database/types";
import { eq, inArray } from "drizzle-orm";
import { in_chunks, rows_per_insert } from "./d1-batch";
import {
	E2E_AWAITING_STAGE,
	E2E_COMMIT_SHA,
	E2E_COMMIT_SHA_SUPERSEDED,
	E2E_DISPATCH_ID,
	E2E_EXTERNAL_PROJECT_ID,
	E2E_PKG_EXTERNAL_ID,
	E2E_PKG_ID,
	E2E_PROJECT_ID,
	E2E_PROJECT_NO_PKG,
	E2E_RUN_AWAITING,
	E2E_RUN_COMPLETED,
	E2E_RUN_EXT_AWAITING,
	E2E_RUN_EXT_SUPERSEDED,
	E2E_RUN_EXT_UNCONFIRMED,
	E2E_SESSION_ID,
	E2E_TEMPLATE_ID,
	E2E_USER_ID,
} from "./pipeline-ids";

/**
 * Re-export the fixture ids from the node-safe `./pipeline-ids` module (single
 * source of truth). Specs import ids from `./pipeline-ids` directly to avoid
 * pulling `bun:sqlite` into Playwright's node loader; the seed imports them here.
 */
export {
	E2E_AWAITING_STAGE,
	E2E_COMMIT_SHA,
	E2E_COMMIT_SHA_SUPERSEDED,
	E2E_EXTERNAL_PROJECT_ID,
	E2E_PKG_EXTERNAL_ID,
	E2E_PKG_ID,
	E2E_PROJECT_ID,
	E2E_PROJECT_NO_PKG,
	E2E_RUN_AWAITING,
	E2E_RUN_COMPLETED,
	E2E_RUN_EXT_AWAITING,
	E2E_RUN_EXT_SUPERSEDED,
	E2E_RUN_EXT_UNCONFIRMED,
	E2E_SESSION_ID,
	E2E_TEMPLATE_ID,
	E2E_USER_ID,
};

/** Far-future session expiry (unix seconds, fixed): 2099-01-01T00:00:00Z. */
const SESSION_EXPIRES_AT = 4_070_908_800;

/**
 * Timestamps are WINDOW-RELATIVE, computed at seed time, NOT fixed calendar
 * dates. The dashboard aggregator filters runs by `started_at >= now - window_ms`
 * (see `packages/core/src/services/pipelines/dashboard.ts`); the smallest UI
 * window is 24h. A fixed past date would fall outside every selectable window so
 * the dashboard would report 0 runs and the count assertions would be hollow.
 * Anchoring the runs ~2h before "now" keeps both inside the default 24h window
 * on every run, so `run_counts.total` is deterministically 2. The exact instant
 * varies run-to-run but the COUNTS (total=2, completed=1) do not, which is all
 * the dashboard spec asserts.
 */
const SEED_AT = Date.now();
const SEED_NOW = new Date(SEED_AT).toISOString();
const E2E_DISPATCH_GRANT_ID = "pipeline-grant_e2e-ext-dispatch";
const RUN_STARTED = new Date(SEED_AT - 2 * 60 * 60 * 1000).toISOString();
const RUN_FINISHED = new Date(SEED_AT - 2 * 60 * 60 * 1000 + 5 * 60 * 1000).toISOString();
// The superseded run is the OLDER waiter: created 15 minutes before the run
// that superseded it, and finished (marked superseded) at the same moment as
// the other finished fixture. Both stay well inside the 24h dashboard window.
const RUN_SUPERSEDED_STARTED = new Date(SEED_AT - 2 * 60 * 60 * 1000 - 15 * 60 * 1000).toISOString();

/**
 * Open `file` with the shipped bun drizzle helpers, creating + migrating it if
 * absent (`migrateBunDatabase` is idempotent). Returns the raw `sqlite` handle
 * so the caller can `sqlite.close()` after seeding.
 *
 * Ensures the parent directory exists first: bun:sqlite cannot create a db file
 * inside a non-existent directory, and `database/` is gitignored so it is absent
 * on a clean CI checkout. `mkdirSync(..., { recursive: true })` is idempotent.
 */
export function open_test_db(file: string): { sqlite: Database; db: DrizzleDatabase } {
	mkdirSync(dirname(file), { recursive: true });
	const sqlite = new Database(file);
	migrateBunDatabase(sqlite);
	const db = createBunDatabase(sqlite);
	// createBunDatabase turns FKs on (D1 parity), but the fixtures are
	// delete-then-insert across independently-seeded suites sharing one user:
	// re-seeding an existing file would otherwise trip on children of the
	// deleted user. The seed connection alone opts out; the worker keeps FKs on.
	sqlite.run("PRAGMA foreign_keys = OFF");
	return { sqlite, db };
}

/**
 * Delete-then-insert the fixture rows on the fixed ids. Idempotent: running
 * twice yields the same state. Children are deleted before parents (FK order)
 * and parents inserted before children.
 */
export async function seed_pipeline_fixtures(db: DrizzleDatabase): Promise<void> {
	await delete_fixtures(db);

	await db.insert(user).values({
		id: E2E_USER_ID,
		name: "E2E Test User",
		email: `${E2E_USER_ID}@test.example`,
		email_verified: SEED_NOW,
		image_url: "https://example.com/x.png",
		task_view: "list",
		// Must be non-null: authMiddleware's session path requires a real
		// github_id/name since every real devpad user signs up via GitHub OAuth.
		// A null github_id here silently fails fake auth with an AUTHENTICATION_ERROR
		// on every pipelines E2E spec (same root cause as the integration suite's
		// createTestUser fix in tests/shared/test-utils.ts — this fixture was the
		// one spot that fix didn't reach).
		github_id: 900_000_002,
		created_at: SEED_NOW,
		updated_at: SEED_NOW,
	} as never);

	await db.insert(session).values({
		id: E2E_SESSION_ID,
		userId: E2E_USER_ID,
		expiresAt: SESSION_EXPIRES_AT,
		access_token: null,
	} as never);

	await db.insert(project).values({
		id: E2E_PROJECT_ID,
		owner_id: E2E_USER_ID,
		name: "e2e-pipeline-project",
		project_id: E2E_PROJECT_ID,
		visibility: "PRIVATE",
		status: "DEVELOPMENT",
		created_at: SEED_NOW,
		updated_at: SEED_NOW,
		created_by: "user",
		modified_by: "user",
		protected: false,
		deleted: false,
	} as never);

	// A second project owned by the same fake user with NO pipeline_package, for
	// the degradation spec's no-package case.
	await db.insert(project).values({
		id: E2E_PROJECT_NO_PKG,
		owner_id: E2E_USER_ID,
		name: "e2e-pipeline-no-pkg",
		project_id: E2E_PROJECT_NO_PKG,
		visibility: "PRIVATE",
		status: "DEVELOPMENT",
		created_at: SEED_NOW,
		updated_at: SEED_NOW,
		created_by: "user",
		modified_by: "user",
		protected: false,
		deleted: false,
	} as never);

	await db.insert(pipeline_package).values({
		id: E2E_PKG_ID,
		owner_id: E2E_USER_ID,
		name: "e2e-pkg",
		repo_url: null,
		default_template_ref: null,
		project_id: E2E_PROJECT_ID,
		created_at: SEED_NOW,
		updated_at: SEED_NOW,
		created_by: "api",
		modified_by: "api",
		protected: false,
		deleted: false,
	} as never);

	// External deploy mode (#155) project: CI owns the deploys, the
	// orchestrator only holds the manual staging→production gate. The
	// external_target JSON mirrors the Zod shape in
	// `packages/schema/src/validation.ts` (`ref`/`timeout_ms`/`gate` are
	// the emitted defaults since the json column stores the resolved value).
	await db.insert(project).values({
		id: E2E_EXTERNAL_PROJECT_ID,
		project_id: E2E_EXTERNAL_PROJECT_ID,
		owner_id: E2E_USER_ID,
		name: "e2e-pipeline-external",
		visibility: "PRIVATE",
		status: "DEVELOPMENT",
		created_at: SEED_NOW,
		updated_at: SEED_NOW,
		created_by: "user",
		modified_by: "user",
		protected: false,
		deleted: false,
	} as never);

	await db.insert(pipeline_package).values({
		id: E2E_PKG_EXTERNAL_ID,
		owner_id: E2E_USER_ID,
		name: "e2e-pkg-external",
		repo_url: "https://github.com/f0rbit/anthropic-search",
		default_template_ref: null,
		project_id: E2E_EXTERNAL_PROJECT_ID,
		deploy_mode: "external",
		external_target: {
			repo: "f0rbit/anthropic-search",
			workflow: "deploy.yml",
			ref: "main",
			timeout_ms: 2_700_000,
			gate: { type: "manual" },
		},
		created_at: SEED_NOW,
		updated_at: SEED_NOW,
		created_by: "api",
		modified_by: "api",
		protected: false,
		deleted: false,
	} as never);

	// Without the approved dispatch grant the awaiting run can't be approved.
	await db.insert(pipeline_grant).values({
		id: E2E_DISPATCH_GRANT_ID,
		package_id: E2E_PKG_EXTERNAL_ID,
		stage_name: "production",
		scope: "github:dispatch:f0rbit/anthropic-search/deploy.yml",
		granted_at: SEED_NOW,
		auto_approved: true,
	});

	await db.insert(pipeline_run).values({
		id: E2E_RUN_COMPLETED,
		package_id: E2E_PKG_ID,
		version_set_id: "vs_v1",
		shape: "atomic",
		kind: "deploy",
		status: "completed",
		current_stage: null,
		resolved_rollout: { type: "atomic" },
		resolved_gates: { [`staging→${E2E_AWAITING_STAGE}`]: { type: "auto" } },
		forced_atomic_reason: null,
		started_at: RUN_STARTED,
		finished_at: RUN_FINISHED,
		created_at: RUN_STARTED,
		updated_at: RUN_FINISHED,
		created_by: "api",
		modified_by: "api",
		protected: false,
		deleted: false,
	} as never);

	await db.insert(pipeline_run).values({
		id: E2E_RUN_AWAITING,
		package_id: E2E_PKG_ID,
		version_set_id: "vs_v1",
		shape: "atomic",
		kind: "deploy",
		status: "awaiting_approval",
		// Real shape: a gate wait parks the run on the stage the gate LEAVES
		// (`stages[stage_index].name`, the just-deployed stage). The gate key
		// below targets atomic-prod.
		current_stage: "staging",
		resolved_rollout: { type: "atomic" },
		resolved_gates: { [`staging→${E2E_AWAITING_STAGE}`]: { type: "manual" } },
		forced_atomic_reason: null,
		started_at: RUN_STARTED,
		finished_at: null,
		created_at: RUN_STARTED,
		updated_at: RUN_STARTED,
		created_by: "api",
		modified_by: "api",
		protected: false,
		deleted: false,
	} as never);

	// External runs target a COMMIT (`version_set_id` null, exactly-one
	// invariant is code-enforced at the service boundary). The external
	// plan walks staging (CI-own, skipped here) then production with an
	// always-manual gate, so the production-gate wait parks the run on
	// `staging` — the stage the gate LEAVES (same shape the state machine
	// persists for orchestrated runs).
	await db.insert(pipeline_run).values({
		id: E2E_RUN_EXT_AWAITING,
		package_id: E2E_PKG_EXTERNAL_ID,
		version_set_id: null,
		commit_sha: E2E_COMMIT_SHA,
		shape: "atomic",
		kind: "deploy",
		status: "awaiting_approval",
		current_stage: "staging",
		resolved_rollout: { type: "atomic" },
		resolved_gates: { "staging→production": { type: "manual" } },
		forced_atomic_reason: null,
		started_at: RUN_STARTED,
		finished_at: null,
		created_at: RUN_STARTED,
		updated_at: RUN_STARTED,
		created_by: "api",
		modified_by: "api",
		protected: false,
		deleted: false,
	} as never);

	// `superseded` (pipeline-supersede plan): this OLDER external run was
	// waiting at the same (package, stage) gate when the awaiting run above
	// arrived, so the convergent supersede marked it terminal and pointed
	// `superseded_by` at the newer run. The run-detail page renders
	// "superseded by <short sha>" linking to that run.
	await db.insert(pipeline_run).values({
		id: E2E_RUN_EXT_SUPERSEDED,
		package_id: E2E_PKG_EXTERNAL_ID,
		version_set_id: null,
		commit_sha: E2E_COMMIT_SHA_SUPERSEDED,
		shape: "atomic",
		kind: "deploy",
		status: "superseded",
		current_stage: "staging",
		superseded_by: E2E_RUN_EXT_AWAITING,
		resolved_rollout: { type: "atomic" },
		resolved_gates: { "staging→production": { type: "manual" } },
		forced_atomic_reason: null,
		started_at: RUN_SUPERSEDED_STARTED,
		finished_at: RUN_FINISHED,
		created_at: RUN_SUPERSEDED_STARTED,
		updated_at: RUN_FINISHED,
		created_by: "api",
		modified_by: "api",
		protected: false,
		deleted: false,
	} as never);

	// `unconfirmed` (#155, non-terminal): CI never reported back within
	// external_target.timeout_ms — outcome unknown until a late CI event
	// or a human cancel resolves it.
	await db.insert(pipeline_run).values({
		id: E2E_RUN_EXT_UNCONFIRMED,
		package_id: E2E_PKG_EXTERNAL_ID,
		version_set_id: null,
		commit_sha: E2E_COMMIT_SHA,
		shape: "atomic",
		kind: "deploy",
		status: "unconfirmed",
		current_stage: "production",
		resolved_rollout: { type: "atomic" },
		resolved_gates: {},
		forced_atomic_reason: null,
		started_at: RUN_STARTED,
		finished_at: null,
		created_at: RUN_STARTED,
		updated_at: RUN_STARTED,
		created_by: "api",
		modified_by: "api",
		protected: false,
		deleted: false,
	} as never);

	// The "dispatch requested" event on the unconfirmed run's timeline has its ledger row: the
	// dispatch went out (status `dispatched`) and CI never reported back.
	await db.insert(pipeline_dispatch).values({
		id: E2E_DISPATCH_ID,
		run_id: E2E_RUN_EXT_UNCONFIRMED,
		stage_name: "production",
		commit_sha: E2E_COMMIT_SHA,
		status: "dispatched",
		error: null,
		requested_by: E2E_USER_ID,
		created_at: RUN_STARTED,
		updated_at: RUN_STARTED,
	} as never);

	for (const chunk of in_chunks(stage_event_rows(), rows_per_insert(pipeline_stage_event))) {
		await db.insert(pipeline_stage_event).values(chunk);
	}

	await db.insert(pipeline_analysis_template).values({
		id: E2E_TEMPLATE_ID,
		owner_id: E2E_USER_ID,
		name: "e2e-template",
		query_dsl: { metric: "error_rate" },
		threshold_dsl: "error_rate > 0.05",
		window_ms: 600_000,
		created_at: SEED_NOW,
		updated_at: SEED_NOW,
		created_by: "api",
		modified_by: "api",
		protected: false,
		deleted: false,
	} as never);
}

type StageEventSeed = {
	run_id: string;
	stage_name: string;
	kind: StageEventKind;
	/** Minutes after the run started. */
	at_min: number;
	payload: Record<string, unknown>;
};

/**
 * A realistic event history per run, in the shapes the orchestrator writes
 * (`runs.ts`, `events.ts`). The awaiting runs carry NO `gate_verdict` for
 * their pending gate — one would read as a recorded decision and hide the
 * approve/deny controls the crawl requires.
 */
const STAGE_EVENTS: readonly StageEventSeed[] = [
	{
		run_id: E2E_RUN_COMPLETED,
		stage_name: "staging",
		kind: "deploy_started",
		at_min: 0,
		payload: { version_set_id: "vs_v1" },
	},
	{
		run_id: E2E_RUN_COMPLETED,
		stage_name: "staging",
		kind: "deploy_completed",
		at_min: 1,
		payload: { version_id: "ver_staging_1" },
	},
	{
		run_id: E2E_RUN_COMPLETED,
		stage_name: "staging",
		kind: "bake_started",
		at_min: 1.5,
		payload: { bake_ms: 120_000 },
	},
	{ run_id: E2E_RUN_COMPLETED, stage_name: "staging", kind: "bake_completed", at_min: 2, payload: {} },
	{
		// The dashboard keys a verdict by its SOURCE stage (`staging→…` in resolved_gates).
		run_id: E2E_RUN_COMPLETED,
		stage_name: "staging",
		kind: "gate_verdict",
		at_min: 3,
		payload: { type: "auto", verdict: "Pass", reason: "auto gate" },
	},
	{
		run_id: E2E_RUN_COMPLETED,
		stage_name: E2E_AWAITING_STAGE,
		kind: "deploy_started",
		at_min: 3.5,
		payload: { version_set_id: "vs_v1" },
	},
	{
		run_id: E2E_RUN_COMPLETED,
		stage_name: E2E_AWAITING_STAGE,
		kind: "deploy_completed",
		at_min: 5,
		payload: { version_id: "ver_prod_1" },
	},
	{
		run_id: E2E_RUN_AWAITING,
		stage_name: "staging",
		kind: "deploy_started",
		at_min: 0,
		payload: { version_set_id: "vs_v1" },
	},
	{
		run_id: E2E_RUN_AWAITING,
		stage_name: "staging",
		kind: "deploy_completed",
		at_min: 1,
		payload: { version_id: "ver_staging_2" },
	},
	{ run_id: E2E_RUN_AWAITING, stage_name: "staging", kind: "bake_started", at_min: 1.5, payload: { bake_ms: 120_000 } },
	{ run_id: E2E_RUN_AWAITING, stage_name: "staging", kind: "bake_completed", at_min: 2.5, payload: {} },
	{
		run_id: E2E_RUN_AWAITING,
		stage_name: E2E_AWAITING_STAGE,
		kind: "approval_requested",
		at_min: 3,
		payload: { gate: "manual" },
	},
	{
		run_id: E2E_RUN_EXT_AWAITING,
		stage_name: "staging",
		kind: "deploy_started",
		at_min: 0,
		payload: { sha: E2E_COMMIT_SHA },
	},
	{
		run_id: E2E_RUN_EXT_AWAITING,
		stage_name: "staging",
		kind: "deploy_completed",
		at_min: 4,
		payload: { sha: E2E_COMMIT_SHA },
	},
	{
		run_id: E2E_RUN_EXT_AWAITING,
		stage_name: "production",
		kind: "approval_requested",
		at_min: 4.5,
		payload: { gate: "manual" },
	},
	// The superseded run: same staging deploy, then replaced while it waited
	// for the same production gate. The `superseded` event's stage_name is the
	// stage it was waiting on; `by_target` is the newer run's commit.
	{
		run_id: E2E_RUN_EXT_SUPERSEDED,
		stage_name: "staging",
		kind: "deploy_started",
		at_min: 0,
		payload: { sha: E2E_COMMIT_SHA_SUPERSEDED },
	},
	{
		run_id: E2E_RUN_EXT_SUPERSEDED,
		stage_name: "staging",
		kind: "deploy_completed",
		at_min: 4,
		payload: { sha: E2E_COMMIT_SHA_SUPERSEDED },
	},
	{
		run_id: E2E_RUN_EXT_SUPERSEDED,
		stage_name: "production",
		kind: "approval_requested",
		at_min: 4.5,
		payload: { gate: "manual" },
	},
	{
		run_id: E2E_RUN_EXT_SUPERSEDED,
		stage_name: "staging",
		kind: "superseded",
		at_min: 5,
		payload: { superseded_by: E2E_RUN_EXT_AWAITING, by_target: E2E_COMMIT_SHA },
	},
	{
		run_id: E2E_RUN_EXT_UNCONFIRMED,
		stage_name: "staging",
		kind: "deploy_completed",
		at_min: 4,
		payload: { sha: E2E_COMMIT_SHA },
	},
	{
		run_id: E2E_RUN_EXT_UNCONFIRMED,
		stage_name: "production",
		kind: "gate_verdict",
		at_min: 9,
		payload: { type: "manual", verdict: "Pass", decided_by: E2E_USER_ID },
	},
	{
		run_id: E2E_RUN_EXT_UNCONFIRMED,
		stage_name: "production",
		kind: "dispatch_requested",
		at_min: 9.5,
		payload: { repo: "f0rbit/anthropic-search", workflow: "deploy.yml", sha: E2E_COMMIT_SHA },
	},
	{
		run_id: E2E_RUN_EXT_UNCONFIRMED,
		stage_name: "production",
		kind: "deploy_started",
		at_min: 10,
		payload: { sha: E2E_COMMIT_SHA },
	},
	{
		run_id: E2E_RUN_EXT_UNCONFIRMED,
		stage_name: "production",
		kind: "timed_out",
		at_min: 55,
		payload: { timeout_ms: 2_700_000 },
	},
];

const STAGE_EVENT_RUNS = [
	E2E_RUN_COMPLETED,
	E2E_RUN_AWAITING,
	E2E_RUN_EXT_AWAITING,
	E2E_RUN_EXT_SUPERSEDED,
	E2E_RUN_EXT_UNCONFIRMED,
];

const stage_event_rows = () =>
	STAGE_EVENTS.map((event, i) => ({
		id: `pipeline-stage-event_e2e_${String(i).padStart(2, "0")}`,
		run_id: event.run_id,
		stage_name: event.stage_name,
		kind: event.kind,
		payload: event.payload,
		ts: new Date(Date.parse(RUN_STARTED) + event.at_min * 60 * 1000).toISOString(),
		idempotency_hash: null,
	}));

async function delete_fixtures(db: DrizzleDatabase): Promise<void> {
	await db.delete(pipeline_stage_event).where(inArray(pipeline_stage_event.run_id, STAGE_EVENT_RUNS));
	await db.delete(pipeline_dispatch).where(eq(pipeline_dispatch.id, E2E_DISPATCH_ID));
	await db.delete(pipeline_run).where(eq(pipeline_run.id, E2E_RUN_AWAITING));
	await db.delete(pipeline_run).where(eq(pipeline_run.id, E2E_RUN_COMPLETED));
	await db.delete(pipeline_run).where(eq(pipeline_run.id, E2E_RUN_EXT_AWAITING));
	await db.delete(pipeline_run).where(eq(pipeline_run.id, E2E_RUN_EXT_SUPERSEDED));
	await db.delete(pipeline_run).where(eq(pipeline_run.id, E2E_RUN_EXT_UNCONFIRMED));
	await db.delete(pipeline_analysis_template).where(eq(pipeline_analysis_template.id, E2E_TEMPLATE_ID));
	await db.delete(pipeline_grant).where(eq(pipeline_grant.id, E2E_DISPATCH_GRANT_ID));
	await db.delete(pipeline_package).where(eq(pipeline_package.id, E2E_PKG_ID));
	await db.delete(pipeline_package).where(eq(pipeline_package.id, E2E_PKG_EXTERNAL_ID));
	await db.delete(project).where(eq(project.id, E2E_PROJECT_NO_PKG));
	await db.delete(project).where(eq(project.id, E2E_PROJECT_ID));
	await db.delete(project).where(eq(project.id, E2E_EXTERNAL_PROJECT_ID));
	await db.delete(session).where(eq(session.id, E2E_SESSION_ID));
	await db.delete(user).where(eq(user.id, E2E_USER_ID));
}
