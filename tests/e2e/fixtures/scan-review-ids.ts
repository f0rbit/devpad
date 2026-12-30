/**
 * @module tests/e2e/fixtures/scan-review-ids
 *
 * Fixed ids for the scan review fixture, with no runtime imports (specs load
 * it under node). The project's row id and slug differ on purpose: a link
 * built from the row id 404s.
 */
export { E2E_SESSION_ID, E2E_USER_ID } from "./outline-ids";

export const E2E_SCAN_PROJECT_ID = "project_e2e-scan" as const;
export const E2E_SCAN_PROJECT_SLUG = "e2e-scan" as const;
export const E2E_SCAN_TRACKER_ID = 990_001 as const;
export const E2E_SCAN_UPDATE_ID = 990_001 as const;
export const E2E_SCAN_TASK_ID = "task_e2e-scan-moved" as const;
export const E2E_SCAN_TASK_TITLE = "E2E scan moved task" as const;
export const E2E_SCAN_CODEBASE_MOVED = "codebase-task_e2e-scan-moved" as const;
