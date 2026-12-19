/**
 * @module core/services/pipelines/supersede
 *
 * Convergent "keep newest waiter" for pipeline runs. When a run reaches
 * `awaiting_approval`, every OLDER deploy run of the same package waiting
 * at the same stage is superseded — terminal, with `superseded_by`
 * pointing at the winner. Runs record no branch/ref, so eligibility is
 * `package_id` + `current_stage` + `kind = "deploy"` + `status =
 * "awaiting_approval"`, decided by `(created_at, id)`.
 *
 * The write is ONE statement: the newest waiter is computed by a
 * correlated subquery INSIDE the UPDATE, so the statement is
 * self-consistent under D1's serialised writes — two simultaneous
 * arrivals always converge to exactly one waiter, whichever order the
 * statements commit in, and re-running it is a no-op. A prior
 * read-then-update would race a stale "newest" between the two
 * statements and let an older arrival win; the single statement cannot.
 *
 * `supersede.ts` is the ONLY writer of the `superseded` status. Run-state
 * transitions go through `runs.ts`'s compare-and-set `update_run_state`;
 * nothing here is reachable for a run in any other status.
 */

import { error_message_with_causes } from "../../utils/error-message.js";
import { pipeline_run } from "@devpad/schema/database/schema";
import type { Database } from "@devpad/schema/database/types";
import { err, ok, type Result } from "@f0rbit/corpus";
import { and, desc, eq, sql } from "drizzle-orm";
import type { ServiceError } from "../errors.js";
import { record_stage_event_row } from "./stage-events.js";

export type SupersededRun = { id: string; stage: string; superseded_by: string };

export type SupersedeWaitingInput = {
	package_id: string;
	stage: string;
	/** ISO timestamp (or Date) stamped onto `finished_at`/`updated_at` of the losers. */
	now: string | Date;
};

const now_iso = (now: string | Date): string => (typeof now === "string" ? now : now.toISOString());

/**
 * The waiting-set predicate, in BOTH the target set and the newest
 * subquery. A missing predicate in the subquery would let a rollback or
 * another stage become `superseded_by`.
 */
const waiting_pred = (package_id: string, stage: string) =>
	and(
		eq(pipeline_run.package_id, package_id),
		eq(pipeline_run.current_stage, stage),
		eq(pipeline_run.kind, "deploy"),
		eq(pipeline_run.status, "awaiting_approval"),
	);

/** The newest waiting run for (package, stage) — the one that survives. */
const newest_waiting_subquery = (db: Database, package_id: string, stage: string) =>
	db
		.select({ id: pipeline_run.id })
		.from(pipeline_run)
		.where(waiting_pred(package_id, stage))
		.orderBy(desc(pipeline_run.created_at), desc(pipeline_run.id))
		.limit(1);

/**
 * Supersede every waiting deploy run at `(package_id, stage)` except the
 * newest one. Idempotent: with one waiter left, the `<>` guard excludes
 * it and zero rows update. One `superseded` stage event per loser, with
 * `{ superseded_by, by_target }` (the winner's sha or version-set id).
 */
export const supersede_waiting = async (
	db: Database,
	input: SupersedeWaitingInput,
): Promise<Result<SupersededRun[], ServiceError>> => {
	const newest = newest_waiting_subquery(db, input.package_id, input.stage);
	const finished_at = now_iso(input.now);
	try {
		const updated = await db
			.update(pipeline_run)
			.set({
				status: "superseded",
				superseded_by: sql`(${newest})`,
				finished_at,
				updated_at: finished_at,
				modified_by: "api",
			})
			.where(and(waiting_pred(input.package_id, input.stage), sql`${pipeline_run.id} <> (${newest})`))
			.returning({
				id: pipeline_run.id,
				stage: pipeline_run.current_stage,
				superseded_by: pipeline_run.superseded_by,
			});
		if (updated.length === 0) return ok([]);
		const winner_id = updated[0].superseded_by;
		if (winner_id === null) {
			return err({
				kind: "store_error",
				operation: "supersede_pipeline_run",
				message: `supersede returned rows without a superseded_by winner for ${input.package_id}/${input.stage}`,
			});
		}
		const by_target = await by_target_of(db, winner_id);
		const superseded: SupersededRun[] = [];
		for (const row of updated) {
			const recorded = await record_stage_event_row(db, {
				run_id: row.id,
				stage_name: row.stage ?? input.stage,
				kind: "superseded",
				payload: { superseded_by: winner_id, by_target },
			});
			if (!recorded.ok) return recorded;
			superseded.push({ id: row.id, stage: row.stage ?? input.stage, superseded_by: winner_id });
		}
		return ok(superseded);
	} catch (e) {
		return err({
			kind: "db_error",
			message: `failed to supersede waiting runs for ${input.package_id}/${input.stage}: ${error_message_with_causes(e)}`,
		});
	}
};

/** The winner's sha (external) or version-set id (orchestrated), for the stage-event payload. */
const by_target_of = async (db: Database, winner_id: string): Promise<string | null> => {
	const rows = await db
		.select({ commit_sha: pipeline_run.commit_sha, version_set_id: pipeline_run.version_set_id })
		.from(pipeline_run)
		.where(eq(pipeline_run.id, winner_id));
	const winner = rows.at(0);
	if (winner === undefined) return null;
	return winner.commit_sha ?? winner.version_set_id ?? null;
};

const newest_first = (a: { id: string; created_at: string }, b: { id: string; created_at: string }): number => {
	if (a.created_at !== b.created_at) return b.created_at.localeCompare(a.created_at);
	return b.id.localeCompare(a.id);
};

export type SupersedeStaleInput = {
	package_id: string;
	dry_run: boolean;
	now: string | Date;
};

/**
 * Supersede every waiting deploy run of the package across ALL its
 * waiting stages — the cleanup verb's core function. `dry_run` runs the
 * same predicate as a SELECT and returns exactly the set a real run
 * would supersede, without writing.
 */
export const supersede_stale = async (
	db: Database,
	input: SupersedeStaleInput,
): Promise<Result<{ superseded: SupersededRun[] }, ServiceError>> => {
	let stage_rows: Array<{ stage: string | null }>;
	try {
		stage_rows = await db
			.select({ stage: pipeline_run.current_stage })
			.from(pipeline_run)
			.where(
				and(
					eq(pipeline_run.package_id, input.package_id),
					eq(pipeline_run.kind, "deploy"),
					eq(pipeline_run.status, "awaiting_approval"),
				),
			);
	} catch (e) {
		return err({
			kind: "db_error",
			message: `failed to read waiting stages for ${input.package_id}: ${error_message_with_causes(e)}`,
		});
	}
	const stages = [
		...new Set(stage_rows.map((row) => row.stage).filter((stage): stage is string => stage !== null)),
	].toSorted();

	const superseded: SupersededRun[] = [];
	if (input.dry_run) {
		for (const stage of stages) {
			const rows = await db
				.select({ id: pipeline_run.id, created_at: pipeline_run.created_at })
				.from(pipeline_run)
				.where(waiting_pred(input.package_id, stage));
			if (rows.length <= 1) continue;
			const newest = rows.toSorted(newest_first)[0];
			for (const row of rows) {
				if (row.id === newest.id) continue;
				superseded.push({ id: row.id, stage, superseded_by: newest.id });
			}
		}
		return ok({ superseded });
	}
	for (const stage of stages) {
		const result = await supersede_waiting(db, { package_id: input.package_id, stage, now: input.now });
		if (!result.ok) return result;
		superseded.push(...result.value);
	}
	return ok({ superseded });
};
