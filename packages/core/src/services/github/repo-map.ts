import type { GithubInstallation, Project } from "@devpad/schema";
import type { Database } from "@devpad/schema/database/types";
import { and, eq, isNull, sql } from "drizzle-orm";
import { github_repo_sync, project } from "@devpad/schema/database/schema";

/**
 * Tenant repo map (AD-4/AD-22) — routes a GitHub webhook's
 * `(installation, repository)` pair to the devpad project it mirrors. Tenant
 * routing is by `installation.id`, never by account name: the installation
 * must be claimed (`user_id` set, not deleted), and the project must belong
 * to THAT devpad user. The join key is GitHub's numeric `repo_id` (survives
 * renames); a normalised `repo_url` is the fallback for projects linked
 * before the App existed, and matching through it backfills `repo_id`. A
 * repo whose project belongs to a different devpad user is simply
 * `unmapped` — never leaked.
 *
 * Phase 6 (AD-22): `tenant_project` is the ONE owner check every
 * installation-derived write resolves its project through, and
 * `bind_repo_sync` is the ONE `github_repo_sync` upsert — it always rewrites
 * `installation_id`, so a reinstall or transfer moves the row to the live
 * installation and drops the previous claimant's mapping (H3).
 */

export type RepositoryRef = {
	id: number;
	name: string;
	full_name: string;
	/** Unknown until a payload carries it (`private` is nullable on the sync row). */
	private?: boolean | null;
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
		await bind_repo_sync(db, {
			repo_id: repository.id,
			repo: repository.full_name,
			installation_id: installation.installation_id,
			private: repository.private ?? null,
			project_id: keyed.id,
		});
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
			await bind_repo_sync(db, {
				repo_id: repository.id,
				repo: repository.full_name,
				installation_id: installation.installation_id,
				private: repository.private ?? null,
				project_id: match.id,
			});
			return { kind: "mapped", project: { ...match, repo_id: repository.id }, backfilled_repo_id: true };
		}
	}

	await bind_repo_sync(db, {
		repo_id: repository.id,
		repo: repository.full_name,
		installation_id: installation.installation_id,
		private: repository.private ?? null,
		project_id: null,
	});
	return { kind: "unmapped" };
};

// ---------------------------------------------------------------------------
// AD-22 chokepoints
// ---------------------------------------------------------------------------

/** The installation identity every tenant check is phrased against. */
export type TenantInstallation = { installation_id: number; user_id: string };

/**
 * AD-22 — the ONE tenant check. Returns the project only when it exists, is
 * not deleted, AND `project.owner_id === installation.user_id`. A mismatch
 * is `null` — callers treat it as unmapped and never write.
 */
export const tenant_project = async (
	db: Database,
	installation: TenantInstallation,
	project_id: string,
): Promise<Project | null> => {
	const rows = await db
		.select()
		.from(project)
		.where(and(eq(project.id, project_id), eq(project.owner_id, installation.user_id), eq(project.deleted, false)));
	if (rows.length === 0) return null;
	return rows[0];
};

export type BindRepoSyncInput = {
	repo_id: number;
	/** The repo's canonical `owner/name` at event time. */
	repo: string;
	installation_id: number;
	/** From the installation repo payload; unknown stays unknown. */
	private?: boolean | null;
	/**
	 * The mapping the caller has ALREADY resolved through `tenant_project`
	 * (`repo_map.resolve`). Omitted by seeding callers, which never touch the
	 * mapping of an installation that already owns the row.
	 */
	project_id?: string | null;
};

/**
 * THE `github_repo_sync` upsert (AD-22; replaces `seed_repo_sync` and
 * `keep_repo_sync_current`). On conflict it ALWAYS writes `installation_id`,
 * `repo` and `private` — a reinstall or transfer moves the row to the live
 * installation. When that move changes `installation_id`, the previous
 * claimant's claim-scoped state (`project_id`, ETag, `since`, backfill
 * cursors, `open_count`, `removed_at`) is cleared and the repo re-maps
 * through the new claimant's own projects.
 */
export const bind_repo_sync = async (db: Database, input: BindRepoSyncInput): Promise<void> => {
	const moved = sql`${github_repo_sync.installation_id} <> ${input.installation_id}`;
	await db
		.insert(github_repo_sync)
		.values({
			repo_id: input.repo_id,
			installation_id: input.installation_id,
			repo: input.repo,
			private: input.private ?? null,
			project_id: input.project_id ?? null,
		})
		.onConflictDoUpdate({
			target: github_repo_sync.repo_id,
			set: {
				installation_id: input.installation_id,
				repo: input.repo,
				private: input.private == null ? sql`${github_repo_sync.private}` : input.private,
				project_id:
					input.project_id === undefined
						? sql`CASE WHEN ${moved} THEN NULL ELSE ${github_repo_sync.project_id} END`
						: sql`CASE WHEN ${moved} THEN NULL ELSE ${input.project_id} END`,
				etag: sql`CASE WHEN ${moved} THEN NULL ELSE ${github_repo_sync.etag} END`,
				since: sql`CASE WHEN ${moved} THEN NULL ELSE ${github_repo_sync.since} END`,
				backfilled_at: sql`CASE WHEN ${moved} THEN NULL ELSE ${github_repo_sync.backfilled_at} END`,
				backfill_page: sql`CASE WHEN ${moved} THEN NULL ELSE ${github_repo_sync.backfill_page} END`,
				open_count: sql`CASE WHEN ${moved} THEN NULL ELSE ${github_repo_sync.open_count} END`,
				removed_at: sql`CASE WHEN ${moved} THEN NULL ELSE ${github_repo_sync.removed_at} END`,
			},
		});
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
