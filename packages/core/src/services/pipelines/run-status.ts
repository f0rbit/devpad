/**
 * @module core/services/pipelines/run-status
 *
 * Pure per-status facts about a pipeline run — no UI, no IO. The dashboard
 * aggregator and the UI status vocabulary (`ui/status.ts` re-exports these)
 * both read them, so a service never depends on `ui/`. Each is an exhaustive
 * `Record<RunStatus, boolean>`: a new status fails the typecheck here. Type-only
 * schema import: this module is bundled into islands via `ui/status.ts`.
 */

import type { RunStatus } from "@devpad/schema/database/schema";

/** Not yet terminal. The ONE source for "still running" (dashboard `in_flight`, the runs tab list). */
export const RUN_IN_FLIGHT = {
	queued: true,
	deploying: true,
	unconfirmed: true,
	baking: true,
	awaiting_approval: true,
	rolling_back: true,
	completed: false,
	rolled_back: false,
	failed: false,
	cancelled: false,
	superseded: false,
} as const satisfies Record<RunStatus, boolean>;

/** A human needs to look: a gate waits on them, or CI never reported back. */
export const RUN_NEEDS_HUMAN = {
	queued: false,
	deploying: false,
	unconfirmed: true,
	baking: false,
	awaiting_approval: true,
	rolling_back: false,
	completed: false,
	rolled_back: false,
	failed: false,
	cancelled: false,
	superseded: false,
} as const satisfies Record<RunStatus, boolean>;

/** `RUN_NEEDS_HUMAN` as a list, for per-status queries (the project tab count). */
export const RUN_NEEDS_HUMAN_STATUSES: readonly RunStatus[] = Object.keys(RUN_NEEDS_HUMAN)
	.filter((key): key is RunStatus => Object.hasOwn(RUN_NEEDS_HUMAN, key))
	.filter((status) => RUN_NEEDS_HUMAN[status]);
