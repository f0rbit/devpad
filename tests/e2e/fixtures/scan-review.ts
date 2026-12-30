/**
 * @module tests/e2e/fixtures/scan-review
 *
 * One PENDING scan diff (NEW, MOVE and DELETE items) on its own project, so
 * the review page hydrates with real content and "Waiting on you" shows a
 * `scan_diff` card.
 */
import { codebase_tasks, project, task, todo_updates, tracker_result } from "@devpad/schema/database/schema";
import type { Database as DrizzleDatabase } from "@devpad/schema/database/types";
import { eq } from "drizzle-orm";
import {
	E2E_SCAN_CODEBASE_MOVED,
	E2E_SCAN_PROJECT_ID,
	E2E_SCAN_PROJECT_SLUG,
	E2E_SCAN_TASK_ID,
	E2E_SCAN_TASK_TITLE,
	E2E_SCAN_TRACKER_ID,
	E2E_SCAN_UPDATE_ID,
	E2E_USER_ID,
} from "./scan-review-ids";

export * from "./scan-review-ids";

const todo = (file: string, line: number, text: string) => ({ file, line, text, context: [`  ${text}`] });

export async function seed_scan_review_fixtures(db: DrizzleDatabase): Promise<void> {
	await delete_scan_review_fixtures(db);

	await db.insert(project).values({
		id: E2E_SCAN_PROJECT_ID,
		owner_id: E2E_USER_ID,
		project_id: E2E_SCAN_PROJECT_SLUG,
		name: "E2E Scan Review",
		status: "DEVELOPMENT",
		visibility: "PRIVATE",
	});
	await db.insert(tracker_result).values({ id: E2E_SCAN_TRACKER_ID, project_id: E2E_SCAN_PROJECT_ID, data: [] });
	await db.insert(codebase_tasks).values({
		id: E2E_SCAN_CODEBASE_MOVED,
		type: "todo",
		text: "// TODO move me",
		file: "src/before.ts",
		line: 3,
		recent_scan_id: E2E_SCAN_TRACKER_ID,
	});
	await db.insert(task).values({
		id: E2E_SCAN_TASK_ID,
		owner_id: E2E_USER_ID,
		project_id: E2E_SCAN_PROJECT_ID,
		title: E2E_SCAN_TASK_TITLE,
		codebase_task_id: E2E_SCAN_CODEBASE_MOVED,
	});
	await db.insert(todo_updates).values({
		id: E2E_SCAN_UPDATE_ID,
		project_id: E2E_SCAN_PROJECT_ID,
		new_id: E2E_SCAN_TRACKER_ID,
		status: "PENDING",
		data: [
			{
				id: "codebase-task_e2e-scan-new",
				tag: "todo",
				type: "NEW",
				data: { old: null, new: todo("src/added.ts", 10, "// TODO add me") },
			},
			{
				id: E2E_SCAN_CODEBASE_MOVED,
				tag: "todo",
				type: "MOVE",
				data: { old: todo("src/before.ts", 3, "// TODO move me"), new: todo("src/after.ts", 7, "// TODO move me") },
			},
			{
				id: "codebase-task_e2e-scan-removed",
				tag: "todo",
				type: "DELETE",
				data: { old: todo("src/removed.ts", 21, "// TODO remove me"), new: null },
			},
		],
	});
}

async function delete_scan_review_fixtures(db: DrizzleDatabase): Promise<void> {
	await db.delete(todo_updates).where(eq(todo_updates.project_id, E2E_SCAN_PROJECT_ID));
	await db.delete(task).where(eq(task.id, E2E_SCAN_TASK_ID));
	await db.delete(codebase_tasks).where(eq(codebase_tasks.id, E2E_SCAN_CODEBASE_MOVED));
	await db.delete(tracker_result).where(eq(tracker_result.project_id, E2E_SCAN_PROJECT_ID));
	await db.delete(project).where(eq(project.id, E2E_SCAN_PROJECT_ID));
}
