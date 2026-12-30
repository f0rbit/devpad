import type { Database } from "@devpad/schema/database/types";
import { ok, type Result } from "@f0rbit/corpus";
import { sql } from "drizzle-orm";
import { errors, type ServiceError } from "../errors.js";

/**
 * A task with an undecided signoff is completed only by deciding it, so every
 * completing UPDATE on `task` carries this in its WHERE. `deciding` exempts the
 * signoff `decide_checkpoint` is deciding right now.
 */
export const no_pending_signoff = (deciding: string | null = null) =>
	sql`NOT EXISTS (SELECT 1 FROM signoff s WHERE s.task_id = task.id AND s.decision IS NULL AND s.id IS NOT ${deciding})`;

/** Completing on behalf of a decision holds only while that signoff is still undecided. */
export const still_undecided = (deciding: string | null) =>
	sql`(${deciding} IS NULL OR EXISTS (SELECT 1 FROM signoff d WHERE d.id = ${deciding} AND d.decision IS NULL))`;

/** For diagnosing a refused write, and for refusing before a multi-field write. */
export async function check_pending_signoff(db: Database, task_id: string): Promise<Result<void, ServiceError>> {
	const rows = await db.all(sql`SELECT 1 FROM signoff WHERE task_id = ${task_id} AND decision IS NULL LIMIT 1`);
	return rows.length === 0 ? ok(undefined) : errors.signoffRequired(task_id);
}
