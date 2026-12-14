import type { GithubInstallation, Project } from "@devpad/schema";
import type { Database } from "@devpad/schema/database/types";
import { and, eq, isNull } from "drizzle-orm";
import { github_repo_sync, project } from "@devpad/schema/database/schema";

/**
 * Tenant repo map (AD-4) — routes a GitHub webhook's `(installation, repository)`
 * pair to the devpad project it mirrors. Tenant routing is by
 * `installation.id`, never by account name: the installation must be claimed
 * (`user_id` set, not deleted), and the project must belong to THAT devpad
 * user. The join key is GitHub's numeric `repo_id` (survives renames); a
 * normalised `repo_url` is the fallback for projects linked before the App
 * existed, and matching through it backfills `repo_id`. A repo whose project
 * belongs to a different devpad user is simply `unmapped` — never leaked.
 */

export type RepositoryRef = {
	id: number;
	name: string;
	full_name: string;
};

export type RepoResolution =
	| { kind: "mapped"; project: Project; backfilled_repo_id: boolean }
	| { kind: "unmapped" }
	| { kind: "not_claimed" }
	| { kind: "suspended" };

export const resolve = async (
	db: Database,
	installation: GithubInstallation,
	repository: RepositoryRef,
): Promise<RepoResolution> => {
	if (installation.user_id == null || installation.deleted_at != null) return { kind: "not_claimed" };
	if (installation.suspended_at != null) return { kind: "suspended" };
	const owner_id = installation.user_id;

	const by_repo_id = await db
		.select()
		.from(project)
		.where(and(eq(project.owner_id, owner_id), eq(project.repo_id, repository.id), eq(project.deleted, false)));
	if (by_repo_id.length > 0) {
		const keyed = by_repo_id[0];
		await keep_repo_sync_current(db, installation.installation_id, repository, keyed.id);
		return { kind: "mapped", project: keyed, backfilled_repo_id: false };
	}

	const normalised = normalise_repo_url(repository.full_name);
	if (normalised) {
		const unkeyed = await db
			.select()
			.from(project)
			.where(and(eq(project.owner_id, owner_id), isNull(project.repo_id), eq(project.deleted, false)));
		const match = unkeyed.find((p) => normalise_repo_url(p.repo_url) === normalised);
		if (match) {
			await db.update(project).set({ repo_id: repository.id }).where(eq(project.id, match.id));
			await keep_repo_sync_current(db, installation.installation_id, repository, match.id);
			return { kind: "mapped", project: { ...match, repo_id: repository.id }, backfilled_repo_id: true };
		}
	}

	await keep_repo_sync_current(db, installation.installation_id, repository, null);
	return { kind: "unmapped" };
};

/** Keeps the per-repo reconcile row (AD-7) pointed at the mapped project and the current repo name — a rename lands here. */
export const keep_repo_sync_current = async (
	db: Database,
	installation_id: number,
	repository: RepositoryRef,
	project_id: string | null,
): Promise<void> => {
	await db
		.insert(github_repo_sync)
		.values({ repo_id: repository.id, installation_id, repo: repository.full_name, project_id })
		.onConflictDoUpdate({ target: github_repo_sync.repo_id, set: { repo: repository.full_name, project_id } });
};

/**
 * Reduces every GitHub repo-URL shape users paste into the canonical
 * `owner/name` pair, lowercased (GitHub names are case-insensitive).
 * Returns null for anything that isn't recognisably a repo.
 */
export const normalise_repo_url = (url: string | null | undefined): string | null => {
	if (!url) return null;
	const trimmed = url
		.trim()
		.replace(/\.git$/i, "")
		.replace(/\/+$/, "");
	if (!trimmed) return null;
	const https_match = trimmed.match(/^https?:\/\/github\.com\/([^/]+)\/([^/?#]+)/i);
	if (https_match) return `${https_match[1]}/${https_match[2]}`.toLowerCase();
	const ssh_match = trimmed.match(/^git@github\.com:([^/]+)\/([^/?#]+)/i);
	if (ssh_match) return `${ssh_match[1]}/${ssh_match[2]}`.toLowerCase();
	const bare_match = trimmed.match(/^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)$/);
	if (bare_match) return `${bare_match[1]}/${bare_match[2]}`.toLowerCase();
	return null;
};
