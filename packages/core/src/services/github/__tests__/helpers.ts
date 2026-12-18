import type { GithubInstallation, Project } from "@devpad/schema";
import type { MirrorIssue } from "../mirror.js";
import { github_installation, github_repo_sync, project, task_event, task_issue } from "@devpad/schema/database/schema";
import type { Database } from "@devpad/schema/database/types";
import { eq } from "drizzle-orm";

import { create_test_db, seed_project, seed_task, seed_user } from "../../graph/__tests__/integration/helpers.js";

export { create_test_db, seed_project, seed_task, seed_user };

let installation_counter = 91000;
export const seed_installation = async (
	db: Database,
	overrides: Partial<GithubInstallation> = {},
): Promise<GithubInstallation> => {
	const installation_id = overrides.installation_id ?? ++installation_counter;
	const user_id = overrides.user_id ?? null;
	await db.insert(github_installation).values({
		installation_id,
		user_id,
		account_id: overrides.account_id ?? installation_id,
		account_login: overrides.account_login ?? "acme",
		account_type: overrides.account_type ?? "User",
		repository_selection: overrides.repository_selection ?? "all",
		permissions: overrides.permissions ?? { issues: "write", contents: "read" },
		suspended_at: overrides.suspended_at ?? null,
		claimed_at: overrides.claimed_at ?? (user_id != null ? new Date().toISOString() : null),
		deleted_at: overrides.deleted_at ?? null,
	});
	const rows = await db
		.select()
		.from(github_installation)
		.where(eq(github_installation.installation_id, installation_id));
	return rows[0]!;
};

/** A claimed installation + a project owned by its devpad user. */
export const seed_mapped_project = async (
	db: Database,
	overrides: {
		owner_id?: string;
		repo_id?: number | null;
		repo_url?: string | null;
	} = {},
): Promise<{ installation: GithubInstallation; project: Project }> => {
	const owner_id = overrides.owner_id ?? (await seed_user(db)).id;
	const installation = await seed_installation(db, { user_id: owner_id });
	const seeded = await seed_project(db, owner_id);
	await db
		.update(project)
		.set({ repo_id: overrides.repo_id ?? null, repo_url: overrides.repo_url ?? null })
		.where(eq(project.id, seeded.id));
	const rows = await db.select().from(project).where(eq(project.id, seeded.id));
	return { installation, project: rows[0]! };
};

let repo_counter = 4000;
let issue_counter = 0;
export const make_issue = (overrides: Partial<MirrorIssue> = {}): MirrorIssue => {
	const repo_id = overrides.repo_id ?? ++repo_counter;
	const number = overrides.number ?? ++issue_counter;
	const repo = overrides.repo ?? "acme/widgets";
	return {
		repo_id,
		repo,
		number,
		title: overrides.title ?? `Fix the frobnicator #${number}`,
		body: overrides.body ?? "It frobnicates too hard.",
		url: overrides.url ?? `https://github.com/${repo}/issues/${number}`,
		node_id: overrides.node_id ?? `I_${repo_id}_${number}`,
		state: overrides.state ?? "open",
		state_reason: overrides.state_reason ?? null,
		labels: overrides.labels ?? ["bug"],
		author_login: overrides.author_login ?? "octocat",
		author_association: overrides.author_association ?? "CONTRIBUTOR",
		comments: overrides.comments ?? 2,
		gh_updated_at: overrides.gh_updated_at ?? "2026-12-14T10:00:00Z",
	};
};

let sync_counter = 4800;
/** Seeds the per-repo sync row the create budget + reconcile paths read. */
export const seed_repo_sync = async (
	db: Database,
	opts: { installation_id: number; repo: string; repo_id?: number; project_id?: string | null },
): Promise<number> => {
	const repo_id = opts.repo_id ?? ++sync_counter;
	await db.insert(github_repo_sync).values({
		repo_id,
		installation_id: opts.installation_id,
		repo: opts.repo,
		project_id: opts.project_id ?? null,
	});
	return repo_id;
};

/** The webhook-style `MirrorUpsertOptions` for a tenant's mirror call. */
export const webhook_opts = { origin: "webhook", create_cap: 30 } as const;

/** Backfill-style options (exempt from the create cap). */
export const backfill_opts = { origin: "backfill", create_cap: 30 } as const;

/** Every task_event row for one subject, insertion order. */
export const events_for = async (db: Database, subject_id: string) => {
	const rows = await db.select().from(task_event).where(eq(task_event.subject_id, subject_id));
	return rows.toSorted((a, b) => a.id - b.id);
};

/** The task_issue row behind a task, or null. */
export const mirror_of = async (db: Database, task_id: string) => {
	const rows = await db.select().from(task_issue).where(eq(task_issue.task_id, task_id));
	return rows[0] ?? null;
};
