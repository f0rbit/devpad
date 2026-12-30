import { sql, type SQL } from "drizzle-orm";

/**
 * For a queue row joined to its project (`alias` is the table or its alias,
 * always a literal): the project is live, or there is none. A deleted
 * project's pages 404, so nothing under it may be listed.
 */
export const live_or_no_project = (alias: string): SQL => {
	const col = (name: string): SQL => sql.raw(`${alias}.${name}`);
	return sql`(${col("id")} IS NULL OR (${col("deleted")} = 0 AND ${col("visibility")} != 'DELETED'))`;
};
