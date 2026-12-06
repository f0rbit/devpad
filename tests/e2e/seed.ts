import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { seed_e2e_fixtures } from "./fixtures/all";
import { open_test_db } from "./fixtures/pipelines";

/**
 * Standalone bun seed entrypoint — seeds the E2E fixture set into the
 * repo-root `database/test.db` BEFORE Playwright boots its webServers.
 *
 * It runs as a pre-test step (`bun run tests/e2e/seed.ts && playwright test`),
 * NOT via Playwright's `globalSetup`: the fixture imports `bun:sqlite`, and the
 * `playwright` bin is node-shebang, so a node-side `globalSetup` cannot load it
 * (`Received protocol 'bun:'`). Keeping the seed on the same bun:sqlite stack the
 * worker/app use is the single-source-of-truth choice; we just run it under bun.
 *
 * Resolves the DB path relative to this file (repo-root `database/test.db`),
 * matching the file the local worker webServer opens
 * (`DATABASE_FILE=../../database/test.db` from packages/worker).
 *
 * `migrateBunDatabase` creates + migrates the file if absent, and the seed is
 * idempotent (delete-then-insert on fixed ids), so this is safe to run
 * repeatedly. The SQLite handle is closed before the process exits, so when
 * Playwright later boots the worker, the worker is the only long-lived writer.
 *
 * The fixture set itself (`fixtures/all.ts`) is shared with the render crawl
 * (`tests/render/crawl.test.ts`), which seeds it into the built Worker's D1.
 */
export async function seed(): Promise<void> {
	const repo_root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
	const db_file = resolve(repo_root, "database", "test.db");

	const { sqlite, db } = open_test_db(db_file);
	try {
		await seed_e2e_fixtures(db, (line) => {
			console.log(`[e2e seed] ${line} into ${db_file}`);
		});
	} finally {
		sqlite.close();
	}
}

if (import.meta.main) {
	await seed();
}
