/**
 * @module tests/e2e/fixtures/all
 *
 * The whole E2E fixture set, seeded in dependency order into any unified
 * drizzle `Database`. Two callers share it (single source of truth):
 *
 * - `tests/e2e/seed.ts` — the bun:sqlite `database/test.db` Playwright's
 *   local servers open.
 * - `tests/render/crawl.test.ts` — the BUILT main Worker's Miniflare D1,
 *   through `TestDb` (verification-hardening 4.4).
 *
 * Every fixture is delete-then-insert on fixed ids, so seeding is idempotent.
 */
import type { Database } from "@devpad/schema/database/types";
import { E2E_CANVAS_PROJECT_ID, seed_canvas_fixtures } from "./canvas";
import { E2E_CANVAS_HOMELAB_PROJECT_ID, seed_canvas_homelab_fixtures } from "./canvas-homelab";
import { E2E_CANVAS_P3_PROJECT_ID, seed_canvas_p3_fixtures } from "./canvas-p3";
import { E2E_CANVAS_STAGING_PROJECT_ID, seed_canvas_staging_fixtures } from "./canvas-staging";
import { E2E_DENSITY_PROJECT_ID, seed_density_fixtures } from "./density";
import { E2E_INBOX_MIRROR_PROJECT_ID, seed_github_issue_fixtures } from "./github-issues";
import { E2E_OUTLINE_PROJECT_ID, seed_outline_fixtures } from "./outline";
import { E2E_PROJECT_ID, seed_pipeline_fixtures } from "./pipelines";
import { E2E_SCAN_PROJECT_ID, seed_scan_review_fixtures } from "./scan-review";
import { seed_waiting_on_you_fixtures } from "./waiting-on-you";

export type SeedStep = { name: string; project_id: string | null; seed: (db: Database) => Promise<void> };

/** In order: the pipelines fixture owns the shared E2E user + session rows the rest reference. */
export const E2E_SEED_STEPS: readonly SeedStep[] = [
	{ name: "pipelines", project_id: E2E_PROJECT_ID, seed: seed_pipeline_fixtures },
	{ name: "outline", project_id: E2E_OUTLINE_PROJECT_ID, seed: seed_outline_fixtures },
	{ name: "waiting-on-you", project_id: null, seed: seed_waiting_on_you_fixtures },
	{ name: "scan review", project_id: E2E_SCAN_PROJECT_ID, seed: seed_scan_review_fixtures },
	{ name: "graph-lens density", project_id: E2E_DENSITY_PROJECT_ID, seed: seed_density_fixtures },
	{ name: "canvas-home synthetic", project_id: E2E_CANVAS_PROJECT_ID, seed: seed_canvas_fixtures },
	{ name: "canvas-home P3", project_id: E2E_CANVAS_P3_PROJECT_ID, seed: seed_canvas_p3_fixtures },
	{ name: "canvas-home staging-shape", project_id: E2E_CANVAS_STAGING_PROJECT_ID, seed: seed_canvas_staging_fixtures },
	{ name: "canvas-home unlinked", project_id: E2E_CANVAS_HOMELAB_PROJECT_ID, seed: seed_canvas_homelab_fixtures },
	{ name: "github-issues inbox", project_id: E2E_INBOX_MIRROR_PROJECT_ID, seed: seed_github_issue_fixtures },
];

export async function seed_e2e_fixtures(db: Database, log: (line: string) => void = () => {}): Promise<void> {
	for (const step of E2E_SEED_STEPS) {
		await step.seed(db);
		log(`seeded ${step.name} fixtures${step.project_id === null ? "" : ` (project=${step.project_id})`}`);
	}
}
