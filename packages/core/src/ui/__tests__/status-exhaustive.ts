/**
 * Type-level proof, checked by `bun run typecheck` (this file is not a
 * `*.test.ts`, so core's tsconfig includes it): every status map is exactly
 * keyed by its source union, and a union member without an entry fails the
 * map's `satisfies`. `status.test.ts` re-runs the second check WITHOUT the
 * `@ts-expect-error` through tsc to show the failure is real.
 */
import type { DispatchStatus, RunStatus, StageEventKind } from "@devpad/schema/database/schema";
import {
	DISPATCH_STATUS,
	PROJECT_STATUS,
	type ProjectStatus,
	RUN_STATUS,
	STAGE_EVENT,
	type StatusSpec,
	TASK_PROGRESS,
	type TaskProgress,
} from "../status";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Expect<T extends true> = T;

export type RunKeys = Expect<Equal<keyof typeof RUN_STATUS, RunStatus>>;
export type StageEventKeys = Expect<Equal<keyof typeof STAGE_EVENT, StageEventKind>>;
export type DispatchKeys = Expect<Equal<keyof typeof DISPATCH_STATUS, DispatchStatus>>;
export type TaskKeys = Expect<Equal<keyof typeof TASK_PROGRESS, TaskProgress>>;
export type ProjectKeys = Expect<Equal<keyof typeof PROJECT_STATUS, ProjectStatus>>;

/** Stands in for a value appended to `RUN_STATUSES` with no map entry. */
type GrownRunStatus = RunStatus | "paused_for_review";

// @ts-expect-error -- "paused_for_review" has no entry in RUN_STATUS, so the exhaustive satisfies fails.
export const grown_run_status = RUN_STATUS satisfies Record<GrownRunStatus, StatusSpec>;
