import { type Column, inArray, type SQL } from "drizzle-orm";

// D1 (Cloudflare SQLite) hard limit: 100 bound parameters per query. Keep a
// margin below the exact limit so statements that carry a FEW extra fixed
// params beside the id list (eq(deleted, false), eq(kind, …)) still fit.
export const D1_PARAM_LIMIT = 99;

/**
 * Chunked read over a potentially large id list. Each chunk's statement binds
 * `chunk.length + reserved_params` values, so `reserved_params` is the count
 * of NON-id bound params `queryFn` adds on top of the inArray condition
 * (e.g. 1 for `and(eq(table.deleted, false), condition)`). Default 0.
 *
 * The second `queryFn` argument is the raw chunk values — needed when the
 * same list feeds MORE than one inArray in one statement (e.g. `near()`'s
 * src-or-dst BFS hop: pass `reserved_params` = 99 − ⌈(100−1)/2⌉ to fit both).
 */
export async function batchedQuery<TRow>(
	values: unknown[],
	queryFn: (condition: SQL, chunk: unknown[]) => Promise<TRow[]>,
	column: Column,
	reserved_params: number = 0,
): Promise<TRow[]> {
	if (values.length === 0) return [];
	const chunk_size = Math.max(1, D1_PARAM_LIMIT - reserved_params);
	if (values.length <= chunk_size) return queryFn(inArray(column, values), values);

	const results: TRow[] = [];
	for (let i = 0; i < values.length; i += chunk_size) {
		const chunk = values.slice(i, i + chunk_size);
		const batch = await queryFn(inArray(column, chunk), chunk);
		results.push(...batch);
	}
	return results;
}

/**
 * Chunked WRITE (DELETE/UPDATE) whose WHERE is an inArray over a potentially
 * large id list — same param-budget contract as `batchedQuery`, but the
 * callback returns one statement result per chunk instead of row arrays.
 */
export async function batched_write<TRow>(
	values: unknown[],
	writeFn: (condition: SQL) => Promise<TRow>,
	column: Column,
): Promise<TRow[]> {
	if (values.length === 0) return [];
	if (values.length <= D1_PARAM_LIMIT) return [await writeFn(inArray(column, values))];

	const results: TRow[] = [];
	for (let i = 0; i < values.length; i += D1_PARAM_LIMIT) {
		results.push(await writeFn(inArray(column, values.slice(i, i + D1_PARAM_LIMIT))));
	}
	return results;
}
