/**
 * @module tests/e2e/fixtures/d1-batch
 *
 * D1 refuses statements with more than 100 bound parameters (`too many SQL
 * variables`); bun:sqlite's limit is far higher, so a multi-row fixture insert
 * that seeds fine for Playwright fails when the render crawl seeds the same
 * fixture into the built Worker's D1. Size every multi-row insert by the
 * table's column count so one statement can never exceed the limit.
 */
import { getTableColumns, type Table } from "drizzle-orm";

export const D1_MAX_BOUND_PARAMS = 100;

/** Rows per INSERT that keep one statement under D1's bound-parameter limit. */
export const rows_per_insert = (table: Table): number =>
	Math.max(1, Math.floor(D1_MAX_BOUND_PARAMS / Object.keys(getTableColumns(table)).length));

export const in_chunks = <T>(rows: readonly T[], size: number): T[][] => {
	const chunks: T[][] = [];
	for (let i = 0; i < rows.length; i += size) chunks.push(rows.slice(i, i + size));
	return chunks;
};
