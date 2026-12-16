import { sql, type SQL } from "drizzle-orm";

/**
 * The "needs you" predicate (AD-12): an open, alive `kind:"human"` task owned
 * by `owner_id`. ONE definition shared by `docs/reviews.ts`'s
 * `pending_human_tasks` (alias `task`) and the inbox's needs-you branch
 * (alias `t`), so the two queues can never disagree about what is pending.
 * `alias` is always a literal at the call sites, never user input.
 */
export const open_human_task = (alias: string, owner_id: string): SQL => {
	const col = (name: string): SQL => sql.raw(`${alias}.${name}`);
	return sql`${col("kind")} = 'human' AND ${col("owner_id")} = ${owner_id} AND ${col("deleted")} = 0 AND ${col("progress")} != 'COMPLETED'`;
};
