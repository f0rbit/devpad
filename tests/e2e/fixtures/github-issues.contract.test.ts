/**
 * Fixture-contract test for the devpad-inbox GitHub-mirror seed
 * (`github-issues.ts`): the full E2E fixture set must seed idempotently into
 * bun:sqlite, and the inbox fixture's delete/insert order must hold with FKs
 * enforced (the render crawl seeds D1 with FKs ON).
 *
 * Runs under `test:unit` (the script's path list includes
 * `tests/e2e/fixtures/`, the only test file there). Needs the `@devpad/schema`
 * dist built (CI builds it before `test:unit`; locally `bun run build:api`
 * first — the BUN_MIGRATIONS_DIR gotcha).
 */
import { github_installation, github_repo_sync, task, task_issue } from "@devpad/schema/database/schema";
import type { Database } from "@devpad/schema/database/types";
import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { eq } from "drizzle-orm";
import { seed_e2e_fixtures } from "./all";
import { seed_github_issue_fixtures } from "./github-issues";
import {
	E2E_INBOX_MIRROR_PROJECT_ID,
	E2E_INSTALLATION_ORG_ID,
	E2E_INSTALLATION_USER_ID,
	E2E_REPO_UI_ID,
	E2E_TASK_HUMAN,
	E2E_TASK_MIRROR_OPEN,
} from "./github-issues-ids";
import { open_test_db } from "./pipelines";

const db_file = "/tmp/devpad-e2e-seed-check.sqlite";
let db: Database;
let sqlite: import("bun:sqlite").Database;

describe("github-issues seed", () => {
	afterAll(() => {
		sqlite?.close();
		rmSync(db_file, { force: true });
	});

	test("the full fixture set seeds cleanly, twice (idempotent)", async () => {
		const opened = open_test_db(db_file);
		db = opened.db;
		sqlite = opened.sqlite;
		await seed_e2e_fixtures(db, () => {});
		await seed_e2e_fixtures(db, () => {});

		const inst = await db
			.select()
			.from(github_installation)
			.where(eq(github_installation.installation_id, E2E_INSTALLATION_USER_ID));
		expect(inst.length).toBe(1);
		expect(inst[0]!.user_id).toBe("test-user-e2e");
		expect(inst[0]!.claimed_at).not.toBeNull();
		const org = await db
			.select()
			.from(github_installation)
			.where(eq(github_installation.installation_id, E2E_INSTALLATION_ORG_ID));
		expect(org[0]!.suspended_at).not.toBeNull();
		expect(org[0]!.account_type).toBe("Organization");

		const syncs = await db.select().from(github_repo_sync);
		const mapped = syncs.find((s) => s.repo_id === E2E_REPO_UI_ID)!;
		expect(mapped.project_id).toBe(E2E_INBOX_MIRROR_PROJECT_ID);
		expect(mapped.open_count).toBe(12);
		expect(mapped.last_reconciled_at).not.toBeNull();

		const mirrors = await db.select().from(task_issue);
		const open = mirrors.find((r) => r.task_id === E2E_TASK_MIRROR_OPEN)!;
		expect(open.number).toBe(23);
		expect(open.labels).toEqual(["bug", "help wanted"]);
		expect(open.author_login).toBe("devpad[bot]");

		const tasks = await db.select().from(task);
		expect(tasks.find((t) => t.id === E2E_TASK_HUMAN)!.kind).toBe("human");
	});

	test("the inbox fixture's delete/insert order is FK-safe", async () => {
		// open_test_db's seed connection opts out of FKs (shared-user deletes);
		// the crawl's D1 seed runs with FKs ON, so prove this fixture alone
		// under enforcement.
		sqlite.run("PRAGMA foreign_keys = ON");
		await seed_github_issue_fixtures(db);
		const inst = await db
			.select()
			.from(github_installation)
			.where(eq(github_installation.installation_id, E2E_INSTALLATION_USER_ID));
		expect(inst.length).toBe(1);
	});
});
