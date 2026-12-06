/**
 * `TestDb` — the integration suite's Provider for direct database access
 * (seeding, cleanup, raw reads) against the SAME database the server under
 * test uses (verification-hardening 4.2). Two real implementations:
 *
 * - `bun_file_test_db`  → the bun:sqlite file the in-process Hono server opens
 *                         (`INTEGRATION_TARGET=bun`, the default).
 * - `d1_test_db`        → the Miniflare local D1 behind the BUILT main Worker
 *                         running in workerd (`INTEGRATION_TARGET=workerd`).
 *
 * Both hand tests the unified drizzle `Database`, with foreign keys enforced
 * (bun:sqlite via `createBunDatabase`'s pragma, D1 natively). `setup.ts`
 * registers the active provider; tests only ever call `open_test_db()`.
 * Nothing outside `setup.ts` and this file may branch on the target.
 */
import { Database as BunSqlite } from "bun:sqlite";
import fs from "node:fs";
import { createBunDatabase } from "@devpad/schema/database/bun";
import type { Database } from "@devpad/schema/database/types";
import { err, ok, type Result } from "@f0rbit/corpus";

export type IntegrationTarget = "bun" | "workerd";

export const integration_target = (value = process.env.INTEGRATION_TARGET): Result<IntegrationTarget, string> => {
	if (value === undefined || value === "" || value === "bun") return ok("bun");
	if (value === "workerd") return ok("workerd");
	return err(`INTEGRATION_TARGET must be "bun" or "workerd", got "${value}"`);
};

export type TestDbConnection = {
	db: Database;
	close: () => void;
};

export type TestDb = {
	target: IntegrationTarget;
	open: () => TestDbConnection;
	/** Release the underlying storage (bun: delete the file; workerd: owned by the harness handle). */
	dispose: () => void;
};

export const bun_file_test_db = (path: string): TestDb => ({
	target: "bun",
	open: () => {
		const sqlite = new BunSqlite(path);
		return {
			db: createBunDatabase(sqlite),
			close: () => {
				sqlite.close();
			},
		};
	},
	dispose: () => {
		if (fs.existsSync(path)) fs.unlinkSync(path);
	},
});

/**
 * `db` is the workerd instance's own `DB` binding as the unified drizzle
 * `Database` (`WorkerdHandle.drizzle`). There is exactly one connection —
 * every `open()` hands out the same instance.
 */
export const d1_test_db = (db: Database): TestDb => ({
	target: "workerd",
	open: () => ({
		db,
		close: () => {
			// Nothing per-connection to release.
		},
	}),
	dispose: () => {
		// The harness handle's `dispose()` removes the persist dir backing this D1.
	},
});

let active: TestDb | null = null;

export const set_test_db = (provider: TestDb | null): void => {
	active = provider;
};

export const has_test_db = (): boolean => active !== null;

/** Open a connection to the server-under-test's database. Integration setup must have run. */
export const open_test_db = (): TestDbConnection => {
	if (active === null) throw new Error("no TestDb registered — integration setup must run first");
	return active.open();
};

/** Run `fn` against a fresh connection, always closing it. */
export const with_test_db = async <T>(fn: (db: Database) => Promise<T>): Promise<T> => {
	const connection = open_test_db();
	try {
		return await fn(connection.db);
	} finally {
		connection.close();
	}
};
