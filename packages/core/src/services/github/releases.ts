import type { GithubInstallation, Project } from "@devpad/schema";
import { project_release, task, task_issue } from "@devpad/schema/database/schema";
import type { Database } from "@devpad/schema/database/types";
import { ok, type Result } from "@f0rbit/corpus";
import { and, eq, isNull, lte, ne, sql } from "drizzle-orm";
import { errors, type ServiceError } from "../errors.js";
import { SqlCompletionEngine } from "../graph/completion.js";
import type { GraphConflictError } from "../graph/graph.js";
import { tenant_project } from "./repo-map.js";

/**
 * devpad-inbox (task 2.4, AD-13) — `release.published` recording + the
 * `complete_on:"released"` completion sweep. Zero GitHub calls: everything
 * here reads the webhook payload and local rows only.
 *
 * The `project_release` row is idempotent on the schema's unique
 * `(repo_id, tag)` — a duplicate delivery (or a second tenant's event for the
 * same repo) inserts nothing and simply re-runs the (idempotent) completion
 * sweep for ITS OWN project. Completions are project-scoped (AD-4 tenant
 * gate): a repo maps to one installation owner's project, and the candidate
 * query filters `task.project_id`, so another tenant's mirrors in the same
 * repo are never touched.
 *
 * Close time: `task_issue.closed_at` (the issue's own `closed_at`, kept by the
 * mirror, cleared on reopen). A mirror completes only when it closed at or
 * before the release's `published_at`; later activity on the issue (comments,
 * labels) never moves the close time.
 */

export type ReleaseError = ServiceError | GraphConflictError;

export type ReleaseRecord = {
	release_id: string | null;
	created: boolean;
	completed_task_ids: string[];
};

export type ReleaseInput = {
	repo_id: number;
	tag: string;
	name: string | null;
	published_at: string;
	prerelease: boolean;
	target_commitish: string | null;
};

export const record_release = async (
	db: Database,
	installation: GithubInstallation,
	project: Project,
	input: ReleaseInput,
): Promise<Result<ReleaseRecord, ReleaseError>> => {
	// AD-22 — the sweep resolves its project through `tenant_project`; a
	// project that isn't the installation claimant's is unmapped, never a
	// write. (`installation.user_id` is non-null on any claimed gate path.)
	if (installation.user_id === null) return errors.tenantMismatch("release event on an unclaimed installation");
	const tenant = { installation_id: installation.installation_id, user_id: installation.user_id };
	const verified = await tenant_project(db, tenant, project.id);
	if (verified === null) return errors.tenantMismatch(`project ${project.id} is not the claimant's project`);
	const target = verified;

	const inserted = await db
		.insert(project_release)
		.values({
			project_id: target.id,
			installation_id: installation.installation_id,
			repo_id: input.repo_id,
			tag: input.tag,
			name: input.name,
			published_at: input.published_at,
			target_commitish: input.target_commitish,
			prerelease: input.prerelease,
		})
		.onConflictDoNothing({ target: [project_release.repo_id, project_release.tag] })
		.returning({ id: project_release.id });

	const created = inserted.length > 0;
	const release_id = created ? inserted[0].id : await existing_release_id(db, input.repo_id, input.tag);

	// Prereleases are recorded but complete nothing (AD-13).
	if (input.prerelease) return ok({ release_id, created, completed_task_ids: [] });

	const completed = await complete_released_mirrors(db, target, input);
	if (!completed.ok) return completed;
	return ok({ release_id, created, completed_task_ids: completed.value });
};

const existing_release_id = async (db: Database, repo_id: number, tag: string): Promise<string | null> => {
	const rows = await db
		.select({ id: project_release.id })
		.from(project_release)
		.where(and(eq(project_release.repo_id, repo_id), eq(project_release.tag, tag)));
	return rows[0]?.id ?? null;
};

/**
 * Every active mirrored task in `project` that meets ALL of:
 * `complete_on = 'released'`, mirror state `closed`, not detached, not
 * completed yet, and `closed_at <= published_at` (see the module
 * docblock for the close-time semantics). One engine completion per task —
 * each is its own atomic state+event write — and every completion is
 * guarded, so re-running the sweep after a partial failure (receipt dropped,
 * GitHub retry) skips what is already COMPLETED.
 */
const complete_released_mirrors = async (
	db: Database,
	project: Project,
	input: ReleaseInput,
): Promise<Result<string[], ReleaseError>> => {
	const candidates = await db
		.select({ id: task.id, rev: task.rev })
		.from(task)
		.innerJoin(task_issue, eq(task_issue.task_id, task.id))
		.where(
			and(
				eq(task.project_id, project.id),
				eq(task.deleted, false),
				ne(task.progress, "COMPLETED"),
				eq(task_issue.repo_id, input.repo_id),
				isNull(task_issue.detached_at),
				eq(task_issue.state, "closed"),
				eq(task_issue.complete_on, "released"),
				// Legacy rows closed before `closed_at` existed fall back to the
				// last observed sync clock; a row with neither never completes.
				lte(sql`coalesce(${task_issue.closed_at}, ${task_issue.gh_updated_at})`, input.published_at),
			),
		);

	const engine = new SqlCompletionEngine(db);
	const completed: string[] = [];
	for (const candidate of candidates) {
		const result = await engine.complete(candidate.id, "github", candidate.rev);
		if (!result.ok) return result;
		completed.push(candidate.id);
	}
	return ok(completed);
};
