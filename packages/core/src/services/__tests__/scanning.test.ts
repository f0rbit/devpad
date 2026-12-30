import { Database as BunSqlite } from "bun:sqlite";
import { describe, expect, mock, test } from "bun:test";
import { eq } from "drizzle-orm";
import { createBunDatabase, migrateBunDatabase } from "@devpad/schema/database/bun";
import {
	codebase_tasks,
	github_installation,
	project,
	signoff,
	task,
	task_issue,
	todo_updates,
	tracker_result,
	user,
} from "@devpad/schema/database/schema";
import type { Database } from "@devpad/schema/database/types";

/**
 * v2.4 (task A5.4) — rewritten against a real in-memory SQLite db instead of
 * the pre-fold hand-rolled mock-db, which didn't (and couldn't easily) fake
 * `db.all(sql\`...\`)` — the raw-SQL query the scanner ⇄ graph reconciliation
 * heuristic (`proposeParent`) needs. `scanGitHubRepo`/`generateDiff` stay
 * `mock.module()`-mocked: that's the correct boundary (a real GitHub API
 * call isn't unit-testable), not something a real DB changes.
 */

mock.module("../scanner/index.js", () => ({
	scanGitHubRepo: async () => ({
		ok: true,
		value: [
			{
				id: "task_1",
				file: "src/main.ts",
				line: 10,
				tag: "todo",
				text: "Fix this",
				context: ["line 9", "line 10", "line 11"],
			},
		],
	}),
	generateDiff: () => [
		{
			id: "task_1",
			tag: "todo",
			type: "NEW",
			data: { old: null, new: { text: "Fix this", line: 10, file: "src/main.ts", context: [] } },
		},
	],
}));

const { initiateScan, getPendingUpdates, getScanHistory, processScanResults } = await import("../scanning.js");

function create_test_db(): Database {
	const sqlite = new BunSqlite(":memory:");
	migrateBunDatabase(sqlite);
	return createBunDatabase(sqlite);
}

async function seed_user_row(db: Database): Promise<string> {
	const id = `user_scan_unit_${crypto.randomUUID()}`;
	await db.insert(user).values({
		id,
		name: "tester",
		email: `${id}@test.example`,
		task_view: "list",
	});
	return id;
}

async function seed_project_row(
	db: Database,
	owner_id: string,
	overrides: Partial<typeof project.$inferInsert> = {},
): Promise<string> {
	const id = overrides.id ?? `project_scan_unit_${crypto.randomUUID()}`;
	await db.insert(project).values({
		id,
		owner_id,
		project_id: id,
		name: "Test Project",
		status: "DEVELOPMENT",
		visibility: "PRIVATE",
		repo_url: "https://github.com/owner/repo",
		repo_id: 12345,
		scan_branch: "main",
		...overrides,
	});
	return id;
}

const scan_item = {
	id: "scan_complete",
	tag: "todo",
	type: "NEW" as const,
	data: { old: null, new: { text: "Fix this", line: 10, file: "src/main.ts", context: [] } },
};

async function seed_accept_payload(db: Database, owner_id: string, project_id: string): Promise<number> {
	const tracked = await db.insert(tracker_result).values({ project_id, data: [] }).returning();
	const update = await db
		.insert(todo_updates)
		.values({ project_id, new_id: tracked[0].id, data: [scan_item] })
		.returning();
	await db.insert(codebase_tasks).values({
		id: "scan_complete",
		text: "Fix this",
		line: 10,
		file: "src/main.ts",
		type: "todo",
		context: null,
		recent_scan_id: tracked[0].id,
		updated_at: new Date().toISOString(),
	});
	return update[0].id;
}

async function seed_scan_task(
	db: Database,
	owner_id: string,
	project_id: string,
	overrides: Partial<typeof task.$inferInsert> = {},
): Promise<string> {
	const id = `task_scan_${crypto.randomUUID().slice(0, 8)}`;
	await db.insert(task).values({
		id,
		title: `scan task ${id}`,
		owner_id,
		project_id,
		codebase_task_id: "scan_complete",
		progress: "UNSTARTED",
		...overrides,
	});
	return id;
}

describe("scanning", () => {
	describe("initiateScan", () => {
		test("is an async generator", () => {
			const db = create_test_db();
			const generator = initiateScan(db, "project_123", "user_abc", "token_abc");
			expect(generator[Symbol.asyncIterator]).toBeDefined();
		});

		test("yields error for missing project", async () => {
			const db = create_test_db();
			const owner_id = await seed_user_row(db);

			const messages: string[] = [];
			for await (const msg of initiateScan(db, "project_missing", owner_id, "token_abc")) {
				messages.push(msg);
			}

			expect(messages).toContain("starting\n");
			expect(messages.some((m) => m.includes("error: project not found"))).toBe(true);
		});

		test("yields error for project without repo", async () => {
			const db = create_test_db();
			const owner_id = await seed_user_row(db);
			const project_id = await seed_project_row(db, owner_id, { repo_url: null });

			const messages: string[] = [];
			for await (const msg of initiateScan(db, project_id, owner_id, "token_abc")) {
				messages.push(msg);
			}

			expect(messages).toContain("starting\n");
			expect(messages.some((m) => m.includes("error: project not linked"))).toBe(true);
		});

		test("yields progress messages for successful scan", async () => {
			const db = create_test_db();
			const owner_id = await seed_user_row(db);
			const project_id = await seed_project_row(db, owner_id);

			const messages: string[] = [];
			for await (const msg of initiateScan(db, project_id, owner_id, "token_abc")) {
				messages.push(msg);
			}

			expect(messages).toContain("starting\n");
			expect(messages.some((m) => m.includes("scanning repo") || m.includes("loading config"))).toBe(true);
			expect(messages).toContain("done\n");
		});
	});

	describe("getPendingUpdates", () => {
		test("returns not_found for non-owned project", async () => {
			const db = create_test_db();
			const owner_id = await seed_user_row(db);
			const project_id = await seed_project_row(db, owner_id);

			const result = await getPendingUpdates(db, project_id, "user_wrong");
			expect(result.ok).toBe(false);
			if (!result.ok) {
				expect(result.error.kind).toBe("not_found");
			}
		});
	});

	describe("getScanHistory", () => {
		test("returns not_found for non-owned project", async () => {
			const db = create_test_db();
			const owner_id = await seed_user_row(db);
			const project_id = await seed_project_row(db, owner_id);

			const result = await getScanHistory(db, project_id, "user_wrong");
			expect(result.ok).toBe(false);
			if (!result.ok) {
				expect(result.error.kind).toBe("not_found");
			}
		});
	});

	// Task 6.5 scanner guard — the COMPLETE action writes progress directly
	// (outside the completion engine), so its WHERE must carry the engine's
	// human-only + active-mirror invariants.
	describe("processScanResults COMPLETE guard", () => {
		test("completes a plain scan task", async () => {
			const db = create_test_db();
			const owner_id = await seed_user_row(db);
			const project_id = await seed_project_row(db, owner_id);
			const update_id = await seed_accept_payload(db, owner_id, project_id);
			const task_id = await seed_scan_task(db, owner_id, project_id);

			const result = await processScanResults(
				db,
				project_id,
				owner_id,
				update_id,
				{ COMPLETE: ["scan_complete"] },
				{},
				true,
			);
			expect(result.ok).toBe(true);

			const row = await db.select().from(task).where(eq(task.id, task_id));
			expect(row[0].progress).toBe("COMPLETED");
		});

		test("never completes a human-only task or an ACTIVE mirror", async () => {
			const db = create_test_db();
			const owner_id = await seed_user_row(db);
			const project_id = await seed_project_row(db, owner_id);
			const update_id = await seed_accept_payload(db, owner_id, project_id);

			const human_id = await seed_scan_task(db, owner_id, project_id, { kind: "human" });
			const mirror_id = await seed_scan_task(db, owner_id, project_id);

			await db.insert(github_installation).values({
				installation_id: 98_700_001,
				user_id: owner_id,
				account_id: 98_700,
				account_login: "scan-owner",
				account_type: "User",
				repository_selection: "all",
				permissions: { issues: "write", contents: "read" },
				claimed_at: new Date().toISOString(),
			});
			await db.insert(task_issue).values({
				task_id: mirror_id,
				installation_id: 98_700_001,
				repo_id: 98_700_002,
				repo: "octo-lab/widgets",
				number: 5,
				url: "https://github.com/octo-lab/widgets/issues/5",
				node_id: "I_scan_guard",
				state: "open",
				labels: [],
				comments: 0,
				complete_on: "closed",
				synced_at: new Date().toISOString(),
			});

			const result = await processScanResults(
				db,
				project_id,
				owner_id,
				update_id,
				{ COMPLETE: ["scan_complete"] },
				{},
				true,
			);
			expect(result.ok).toBe(true);

			const rows = await db.select().from(task).where(eq(task.codebase_task_id, "scan_complete"));
			const by_id = new Map(rows.map((row) => [row.id, row]));
			expect(by_id.get(human_id)?.progress).toBe("UNSTARTED");
			expect(by_id.get(mirror_id)?.progress).toBe("UNSTARTED");
		});

		test("never completes a task with a pending signoff", async () => {
			const db = create_test_db();
			const owner_id = await seed_user_row(db);
			const project_id = await seed_project_row(db, owner_id);
			const update_id = await seed_accept_payload(db, owner_id, project_id);
			const task_id = await seed_scan_task(db, owner_id, project_id);
			await db.insert(signoff).values({ subject_kind: "stage", subject_id: "s", checkpoint: "plan", task_id });

			const result = await processScanResults(
				db,
				project_id,
				owner_id,
				update_id,
				{ COMPLETE: ["scan_complete"] },
				{},
				true,
			);
			expect(result.ok).toBe(true);

			const row = await db.select().from(task).where(eq(task.id, task_id));
			expect(row[0].progress).toBe("UNSTARTED");
		});
	});
});
