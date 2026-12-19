/**
 * @module @devpad/cli/pipelines-tidy
 *
 * Pure helpers for the pipeline-supersede ops verbs (plan task 1.5):
 *
 * - `parse_duration` - `--older-than` / `--cancel-stuck-older-than`
 *   values (`30m|8h|7d`) into milliseconds.
 * - `parse_run_time` / `run_age_ms` - run age from `created_at`, which
 *   is either an ISO stamp (service layer) or SQLite's
 *   `CURRENT_TIMESTAMP` shape (`YYYY-MM-DD HH:MM:SS`, UTC, no T/Z).
 *   Reading the SQLite shape as local time would skew every age by the
 *   host's UTC offset, so it is normalised to UTC.
 * - `select_stuck` - the `supersede-stale --cancel-stuck-older-than`
 *   filter: ORCHESTRATED runs only (a `version_set_id` target; external
 *   runs have the DO's deploy-timeout/unconfirmed path instead),
 *   non-terminal, older than the cutoff, stalest first.
 * - `group_stale` - the read-only `runs stale` census: non-terminal
 *   runs grouped by status, stalest first within each group.
 * - `in_flight_statuses` - the census fetch list, derived from
 *   RUN_STATUSES + `is_terminal_status` (the exported sources of truth;
 *   a status is in flight exactly when it is not terminal).
 * - `resolve_tidy_http` - direct-orchestrator identity: DEVPAD_* env
 *   first, `PIPELINES_TOKEN` as the operator's .env fallback. The token
 *   is never printed by any consumer.
 * - `format_age_ms` / `run_mode` / `describe_run` - line rendering.
 *
 * No IO, no console, no clock - every helper injects `now`.
 */

import { is_terminal_status } from "@devpad/core/services/pipelines/state-machine";
import { RUN_STATUSES, type RunStatus } from "@devpad/schema/database/schema";
import type { PipelineRunWire } from "@devpad/schema/pipelines";
import { type OrchestratorHttpInput, type Verified } from "./pipelines-verify";

/** The subset of the run wire (`pipeline_run_wire`) the helpers read. */
export type TidyRun = Pick<
	PipelineRunWire,
	"id" | "package_id" | "kind" | "status" | "current_stage" | "version_set_id" | "commit_sha" | "created_at"
>;

const UNIT_MS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000 };

export const parse_duration = (raw: string): Verified<number> => {
	const match = /^(\d+)([mhd])$/.exec(raw);
	if (match === null) return { ok: false, error: `duration must look like 30m, 8h or 7d; got "${raw}"` };
	return { ok: true, value: Number(match[1]) * UNIT_MS[match[2]] };
};

const SQLITE_TS = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

/** Millisecond epoch for a run timestamp, or NaN when unparseable. */
export const parse_run_time = (raw: string): number => {
	if (SQLITE_TS.test(raw)) return Date.parse(`${raw.replace(" ", "T")}Z`);
	return Date.parse(raw);
};

export const run_age_ms = (run: TidyRun, now: number): number => {
	const created = parse_run_time(run.created_at);
	if (Number.isNaN(created)) return Number.NaN;
	return Math.max(0, now - created);
};

const is_stale = (run: TidyRun, now: number, older_than_ms: number): boolean => run_age_ms(run, now) > older_than_ms;

const stalest_first = (runs: TidyRun[], now: number): TidyRun[] =>
	runs.toSorted((a, b) => run_age_ms(b, now) - run_age_ms(a, now));

/**
 * Orchestrated-only stuck runs for the cancel half of
 * `supersede-stale`: a `version_set_id` target (external runs carry a
 * commit SHA and resolve through the DO's timeout/unconfirmed path),
 * still non-terminal, older than the cutoff, stalest first.
 */
export const select_stuck = (runs: readonly TidyRun[], now: number, older_than_ms: number): TidyRun[] =>
	stalest_first(
		runs.filter(
			(run) => run.version_set_id !== null && !is_terminal_status(run.status) && is_stale(run, now, older_than_ms),
		),
		now,
	);

export type StaleGroup = { status: RunStatus; runs: TidyRun[] };

export const group_stale = (runs: readonly TidyRun[], now: number, older_than_ms: number): StaleGroup[] => {
	const by_status = new Map<RunStatus, TidyRun[]>();
	for (const run of runs) {
		if (is_terminal_status(run.status) || !is_stale(run, now, older_than_ms)) continue;
		const bucket = by_status.get(run.status) ?? [];
		bucket.push(run);
		by_status.set(run.status, bucket);
	}
	return [...by_status.entries()].map(([status, group_runs]) => ({ status, runs: stalest_first(group_runs, now) }));
};

/**
 * The census fetch list - exactly the statuses core's RUN_IN_FLIGHT
 * marks true, derived from the exported sources of truth instead of a
 * local copy.
 */
export const in_flight_statuses = (): RunStatus[] => RUN_STATUSES.filter((status) => !is_terminal_status(status));

export type TidyHttpEnv = {
	devpad_pipelines_url?: string;
	devpad_pipelines_token?: string;
	pipelines_token?: string;
};

export const resolve_tidy_http = (
	options: { orchestratorUrl?: string; token?: string },
	env: TidyHttpEnv,
): Verified<OrchestratorHttpInput> => {
	const url = options.orchestratorUrl ?? env.devpad_pipelines_url;
	const token = options.token ?? env.devpad_pipelines_token ?? env.pipelines_token;
	if (url === undefined || url === "" || token === undefined || token === "") {
		return {
			ok: false,
			error:
				"requires DEVPAD_PIPELINES_URL + DEVPAD_PIPELINES_TOKEN (or PIPELINES_TOKEN) - via env or --orchestrator-url/--token",
		};
	}
	return { ok: true, value: { pipelines_url: url, pipelines_token: token } };
};

export const run_mode = (run: TidyRun): "orchestrated" | "external" =>
	run.version_set_id !== null ? "orchestrated" : "external";

export const format_age_ms = (ms: number): string => {
	if (Number.isNaN(ms)) return "unknown";
	const minutes = Math.floor(ms / UNIT_MS.m);
	const hours = Math.floor(minutes / 60);
	const days = Math.floor(hours / 24);
	if (days > 0) return hours % 24 > 0 ? `${String(days)}d ${String(hours % 24)}h` : `${String(days)}d`;
	if (hours > 0) return minutes % 60 > 0 ? `${String(hours)}h ${String(minutes % 60)}m` : `${String(hours)}h`;
	return `${String(minutes)}m`;
};

/** One census line: id, package, kind, mode, stage, age. */
export const describe_run = (run: TidyRun, now: number): string =>
	[run.id, run.package_id, run.kind, run_mode(run), run.current_stage ?? "-", format_age_ms(run_age_ms(run, now))].join(
		"  ",
	);
