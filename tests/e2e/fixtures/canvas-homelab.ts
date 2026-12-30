/**
 * @module tests/e2e/fixtures/canvas-homelab
 *
 * The common real project shape: a handful of tasks with no parents or links
 * at all. The canvas must open it as a readable grid with whole titles.
 */

import { project, project_view_state, task } from "@devpad/schema/database/schema";
import type { Database as DrizzleDatabase } from "@devpad/schema/database/types";
import { eq } from "drizzle-orm";
import { E2E_USER_ID } from "./canvas-ids";
import { in_chunks, rows_per_insert } from "./d1-batch";

export const E2E_CANVAS_HOMELAB_PROJECT_ID = "e2e-canvas-homelab-project";

export const E2E_CANVAS_HOMELAB_TITLES = [
	"Move the NAS backups offsite",
	"Replace the failing UPS battery",
	"Set up wireguard on the router",
	"Renew the wildcard certificate",
	"Label the patch panel",
	"Pin container image versions",
	"Add disk alerts to the dashboard",
	"Document the restore procedure",
	"Upgrade the hypervisor",
	"Split IoT devices onto a VLAN",
	"Rotate the database passwords",
	"Clean up unused DNS records",
	"Test a cold boot of the rack",
	"Automate photo library sync",
	"Order a spare boot drive",
] as const;

const SEED_NOW = new Date().toISOString();

export async function seed_canvas_homelab_fixtures(db: DrizzleDatabase): Promise<void> {
	await db.delete(project_view_state).where(eq(project_view_state.project_id, E2E_CANVAS_HOMELAB_PROJECT_ID));
	await db.delete(task).where(eq(task.project_id, E2E_CANVAS_HOMELAB_PROJECT_ID));
	await db.delete(project).where(eq(project.id, E2E_CANVAS_HOMELAB_PROJECT_ID));

	await db.insert(project).values({
		id: E2E_CANVAS_HOMELAB_PROJECT_ID,
		owner_id: E2E_USER_ID,
		name: E2E_CANVAS_HOMELAB_PROJECT_ID,
		project_id: E2E_CANVAS_HOMELAB_PROJECT_ID,
		visibility: "PRIVATE",
		status: "DEVELOPMENT",
		created_at: SEED_NOW,
		updated_at: SEED_NOW,
		created_by: "user",
		modified_by: "user",
		protected: false,
		deleted: false,
	});

	const rows = E2E_CANVAS_HOMELAB_TITLES.map((title, index) => ({
		id: `e2e-homelab-${String(index)}`,
		owner_id: E2E_USER_ID,
		project_id: E2E_CANVAS_HOMELAB_PROJECT_ID,
		title,
		kind: "task" as const,
		progress: index === 2 ? ("IN_PROGRESS" as const) : ("UNSTARTED" as const),
		priority: index % 5 === 0 ? ("HIGH" as const) : ("LOW" as const),
		visibility: "PRIVATE" as const,
		completion_policy: "manual" as const,
		created_at: SEED_NOW,
		updated_at: SEED_NOW,
		created_by: "user" as const,
		modified_by: "user" as const,
		protected: false,
		deleted: false,
		rev: 0,
	}));
	for (const chunk of in_chunks(rows, rows_per_insert(task))) await db.insert(task).values(chunk);
}
