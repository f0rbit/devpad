/**
 * Installation lifecycle (devpad-inbox task 1.5, AD-1/AD-10). The fixed
 * contract task 1.6's webhook dispatch builds on:
 *
 * - `resolve(db, installation_id)` → claimed | unclaimed | suspended |
 *   deleted | unknown, with the row when it exists.
 * - `apply_installation_event(db, provider, payload)` — Zod-parses the raw
 *   webhook payload and applies `installation` (created/deleted/suspend/
 *   unsuspend/new_permissions_accepted), `installation_repositories`
 *   (added/removed) and the repo-level `repository` (renamed) events.
 *
 * Claiming is task 1.5's install-claim flow (`install_claim.verify_and_claim`);
 * `installation.created` only ever upserts an UNCLAIMED row — it never
 * overwrites an existing claim.
 */

import { ok, type Result } from "@f0rbit/corpus";
import { z } from "zod";
import { and, count, eq, inArray, isNull, sql, sum } from "drizzle-orm";
import type { GithubInstallation, GithubRepoSync } from "@devpad/schema";
import {
	GITHUB_ACCOUNT_TYPES,
	GITHUB_REPOSITORY_SELECTIONS,
	github_installation,
	github_repo_sync,
	type GithubAccountType,
	type GithubRepositorySelection,
} from "@devpad/schema/database/schema";
import type { Database } from "@devpad/schema/database/types";
import { createLogger } from "../../utils/logger.js";
import { errors, type ServiceError } from "../errors.js";
import type { GitHubAppProvider } from "./app-provider.js";
import { detach_mirrors, now_iso } from "./mirror.js";

const log = createLogger("github:installations");

export type InstallationResolution =
	| { kind: "claimed"; installation: GithubInstallation }
	| { kind: "unclaimed"; installation: GithubInstallation }
	| { kind: "suspended"; installation: GithubInstallation }
	| { kind: "deleted"; installation: GithubInstallation }
	| { kind: "unknown" };

/**
 * Tenant gate for every non-lifecycle webhook (AD-4): only a claimed,
 * not-deleted, not-suspended installation may mirror. `deleted` outranks
 * `unclaimed`/`suspended` (a deleted row is gone regardless); an unclaimed
 * suspended row is still unclaimed.
 */
export const resolve = async (db: Database, installation_id: number): Promise<InstallationResolution> => {
	const rows = await db
		.select()
		.from(github_installation)
		.where(eq(github_installation.installation_id, installation_id));
	if (rows.length === 0) return { kind: "unknown" };
	const row = rows[0];
	if (row.deleted_at !== null) return { kind: "deleted", installation: row };
	if (row.user_id === null) return { kind: "unclaimed", installation: row };
	if (row.suspended_at !== null) return { kind: "suspended", installation: row };
	return { kind: "claimed", installation: row };
};

// ---------------------------------------------------------------------------
// Webhook payload schemas (Zod-parse every payload)
// ---------------------------------------------------------------------------

const account_schema = z.object({ id: z.number(), login: z.string(), type: z.string() });

const installation_ref_schema = z.object({ id: z.number().int().positive() });

const repo_ref_schema = z.object({ id: z.number().int().positive(), name: z.string(), full_name: z.string() });

const installation_event_schema = z.object({
	action: z.enum(["created", "deleted", "suspend", "unsuspend", "new_permissions_accepted"]),
	installation: z.object({
		id: z.number().int().positive(),
		account: account_schema.nullable(),
		repository_selection: z.string(),
		permissions: z.record(z.string(), z.string()).optional(),
		repositories: z.array(repo_ref_schema).optional(),
	}),
});

const installation_repositories_schema = z.object({
	action: z.enum(["added", "removed"]),
	installation: installation_ref_schema,
	repositories_added: z.array(repo_ref_schema).default([]),
	repositories_removed: z.array(repo_ref_schema).default([]),
});

const repository_event_schema = z.object({
	action: z.string(),
	installation: installation_ref_schema,
	repository: repo_ref_schema,
});

export type InstallationEventOutcome = { status: "applied"; event: string } | { status: "ignored"; reason: string };

export type InstallationEventError = ServiceError;

/**
 * Applies one installation-lifecycle webhook payload (AD-10). Unrecognised
 * payloads are typed no-ops — a webhook we can't parse must never fail the
 * delivery, because GitHub would otherwise retry forever.
 */
export const apply_installation_event = async (
	db: Database,
	provider: GitHubAppProvider,
	payload: unknown,
): Promise<Result<InstallationEventOutcome, InstallationEventError>> => {
	const installation = installation_event_schema.safeParse(payload);
	if (installation.success) return apply_installation_lifecycle(db, provider, installation.data);

	const repositories = installation_repositories_schema.safeParse(payload);
	if (repositories.success) return apply_repositories_event(db, repositories.data);

	const repository = repository_event_schema.safeParse(payload);
	if (repository.success) return apply_repository_event(db, repository.data);

	return ok({ status: "ignored", reason: "unrecognised_lifecycle_payload" });
};

// ---------------------------------------------------------------------------
// `installation` events
// ---------------------------------------------------------------------------

type InstallationEvent = z.infer<typeof installation_event_schema>;

const apply_installation_lifecycle = async (
	db: Database,
	provider: GitHubAppProvider,
	payload: InstallationEvent,
): Promise<Result<InstallationEventOutcome, InstallationEventError>> => {
	const installation = payload.installation;

	if (payload.action === "created") {
		if (installation.account === null) return ok({ status: "ignored", reason: "installation_account_missing" });
		const account_type = z.enum(GITHUB_ACCOUNT_TYPES).safeParse(installation.account.type);
		if (!account_type.success) return ok({ status: "ignored", reason: "unsupported_account_type" });

		const repository_selection = z
			.enum(GITHUB_REPOSITORY_SELECTIONS)
			.catch("selected")
			.parse(installation.repository_selection);
		await upsert_installation_row(db, {
			id: installation.id,
			account_id: installation.account.id,
			account_login: installation.account.login,
			account_type: account_type.data,
			repository_selection,
			permissions: installation.permissions ?? {},
		});

		await seed_created_repos(
			db,
			provider,
			installation.id,
			installation.repository_selection,
			installation.repositories,
		);
		return ok({ status: "applied", event: "installation.created" });
	}

	const existing = await select_installation(db, installation.id);
	if (existing === null) return ok({ status: "ignored", reason: "unknown_installation" });

	switch (payload.action) {
		case "deleted": {
			await db
				.update(github_installation)
				.set({ deleted_at: now_iso() })
				.where(eq(github_installation.installation_id, installation.id));
			const detached = await detach_mirrors(db, { installation_id: installation.id });
			if (!detached.ok) return detached;
			return ok({ status: "applied", event: "installation.deleted" });
		}
		case "suspend": {
			await db
				.update(github_installation)
				.set({ suspended_at: now_iso() })
				.where(eq(github_installation.installation_id, installation.id));
			return ok({ status: "applied", event: "installation.suspend" });
		}
		case "unsuspend": {
			await db
				.update(github_installation)
				.set({ suspended_at: null })
				.where(eq(github_installation.installation_id, installation.id));
			return ok({ status: "applied", event: "installation.unsuspend" });
		}
		case "new_permissions_accepted": {
			await db
				.update(github_installation)
				.set({ permissions: installation.permissions ?? {} })
				.where(eq(github_installation.installation_id, installation.id));
			return ok({ status: "applied", event: "installation.new_permissions_accepted" });
		}
	}
};

/** AD-10 — seed `github_repo_sync` from the payload's repositories, or paged `GET /installation/repositories` for `all`. Best effort: a provider failure skips seeding; `repo_map.resolve` re-seeds per event later. */
const seed_created_repos = async (
	db: Database,
	provider: GitHubAppProvider,
	installation_id: number,
	selection: string,
	payload_repos: Array<{ id: number; name: string; full_name: string }> | undefined,
): Promise<void> => {
	if (payload_repos !== undefined && payload_repos.length > 0) {
		for (const repo of payload_repos) await seed_repo_sync(db, installation_id, repo, null);
		return;
	}
	if (selection !== "all") return;
	const repos = await provider.installation_repos(String(installation_id));
	if (!repos.ok) {
		// Degrades visibly: `repo_map.resolve` re-seeds per event, but ops should see it.
		log.warn("installation repo seed skipped — provider failed", { installation_id, error: repos.error });
		return;
	}
	for (const repo of repos.value) {
		await seed_repo_sync(db, installation_id, { id: repo.id, name: repo.full_name, full_name: repo.full_name }, null);
	}
};

// ---------------------------------------------------------------------------
// `installation_repositories` + repo-level `repository` events
// ---------------------------------------------------------------------------

type RepositoriesEvent = z.infer<typeof installation_repositories_schema>;
type RepositoryEvent = z.infer<typeof repository_event_schema>;

/**
 * Insert-or-refresh one per-repo sync row WITHOUT clobbering its project
 * mapping (unlike `repo_map.keep_repo_sync_current`, which is the webhook
 * path's resolver and owns `project_id`). A re-added repo also un-removes.
 */
const seed_repo_sync = async (
	db: Database,
	installation_id: number,
	repo: { id: number; name: string; full_name: string },
	removed_at: string | null,
): Promise<void> => {
	await db
		.insert(github_repo_sync)
		.values({ repo_id: repo.id, installation_id, repo: repo.full_name, project_id: null, removed_at })
		.onConflictDoUpdate({ target: github_repo_sync.repo_id, set: { repo: repo.full_name, removed_at } });
};

const apply_repositories_event = async (
	db: Database,
	payload: RepositoriesEvent,
): Promise<Result<InstallationEventOutcome, InstallationEventError>> => {
	const existing = await select_installation(db, payload.installation.id);
	if (existing === null) return ok({ status: "ignored", reason: "unknown_installation" });

	if (payload.action === "added") {
		for (const repo of payload.repositories_added) await seed_repo_sync(db, payload.installation.id, repo, null);
		return ok({ status: "applied", event: "installation_repositories.added" });
	}

	for (const repo of payload.repositories_removed) {
		await seed_repo_sync(db, payload.installation.id, repo, now_iso());
		const detached = await detach_mirrors(db, { repo_id: repo.id });
		if (!detached.ok) return detached;
	}
	return ok({ status: "applied", event: "installation_repositories.removed" });
};

const apply_repository_event = async (
	db: Database,
	payload: RepositoryEvent,
): Promise<Result<InstallationEventOutcome, InstallationEventError>> => {
	if (payload.action !== "renamed") return ok({ status: "ignored", reason: `repository_${payload.action}` });
	const existing = await select_installation(db, payload.installation.id);
	if (existing === null) return ok({ status: "ignored", reason: "unknown_installation" });
	await seed_repo_sync(db, payload.installation.id, payload.repository, null);
	return ok({ status: "applied", event: "repository.renamed" });
};

// ---------------------------------------------------------------------------
// shared helpers
// ---------------------------------------------------------------------------

export type InstallationFacts = {
	id: number;
	account_id: number;
	account_login: string;
	account_type: GithubAccountType;
	repository_selection: GithubRepositorySelection;
	permissions: Record<string, string>;
};

/**
 * Insert-or-refresh the row from fresh GitHub facts WITHOUT ever touching
 * the claim (`user_id`/`claimed_at`): `installation.created` upserts an
 * UNCLAIMED row, and the install claim uses the same write to guarantee the
 * row exists before its guarded claim UPDATE. Never collides with a
 * tombstone PK — a deleted row is refreshed in place, not resurrected.
 */
export const upsert_installation_row = async (db: Database, facts: InstallationFacts): Promise<GithubInstallation> => {
	const existing = await select_installation_any(db, facts.id);
	if (existing === null) {
		const inserted = await db
			.insert(github_installation)
			.values({
				installation_id: facts.id,
				user_id: null,
				account_id: facts.account_id,
				account_login: facts.account_login,
				account_type: facts.account_type,
				repository_selection: facts.repository_selection,
				permissions: facts.permissions,
			})
			.returning();
		return inserted[0];
	}
	// Re-delivery / re-setup: refresh the GitHub-side facts, keep the claim.
	const updated = await db
		.update(github_installation)
		.set({
			account_id: facts.account_id,
			account_login: facts.account_login,
			account_type: facts.account_type,
			repository_selection: facts.repository_selection,
			permissions: facts.permissions,
		})
		.where(eq(github_installation.installation_id, facts.id))
		.returning();
	return updated[0];
};

const select_installation = async (db: Database, installation_id: number): Promise<GithubInstallation | null> => {
	const rows = await db
		.select()
		.from(github_installation)
		.where(and(eq(github_installation.installation_id, installation_id), isNull(github_installation.deleted_at)));
	return rows[0] ?? null;
};

/** Includes deleted rows — the `created` branch must never collide with a tombstone PK. */
const select_installation_any = async (db: Database, installation_id: number): Promise<GithubInstallation | null> => {
	const rows = await db
		.select()
		.from(github_installation)
		.where(eq(github_installation.installation_id, installation_id));
	return rows[0] ?? null;
};

// ---------------------------------------------------------------------------
// management API (AD-19) — everything the settings UI needs, owner-scoped
// ---------------------------------------------------------------------------

export type InstallationSummary = {
	installation: GithubInstallation;
	repo_count: number;
	mapped_count: number;
	unmapped_count: number;
};

/**
 * The caller's claimed installations with their repo counts. Unclaimed rows
 * (`user_id` NULL) belong to no one and are never listed; deleted rows are
 * gone. `inarray-small`: the id list is the caller's own installations —
 * GitHub Apps are installed a handful of times per account, never a bulk set.
 */
export const list_for_user = async (db: Database, user_id: string): Promise<InstallationSummary[]> => {
	const rows = await db
		.select()
		.from(github_installation)
		.where(and(eq(github_installation.user_id, user_id), isNull(github_installation.deleted_at)));
	if (rows.length === 0) return [];
	const ids = rows.map((row) => row.installation_id);
	const counts = await db
		.select({
			installation_id: github_repo_sync.installation_id,
			total: count(),
			mapped: sum(sql`CASE WHEN ${github_repo_sync.project_id} IS NOT NULL THEN 1 ELSE 0 END`).mapWith(Number),
		})
		.from(github_repo_sync)
		// inarray-small: the caller's own installations — a handful per account
		.where(and(inArray(github_repo_sync.installation_id, ids), isNull(github_repo_sync.removed_at)))
		.groupBy(github_repo_sync.installation_id);
	return rows.map((installation) => {
		const count_row = counts.find((row) => row.installation_id === installation.installation_id);
		const repo_count = count_row?.total ?? 0;
		const mapped_count = count_row?.mapped ?? 0;
		return { installation, repo_count, mapped_count, unmapped_count: repo_count - mapped_count };
	});
};

/** The caller's installation or `null` — unknown AND foreign ids are indistinguishable. */
const owned_installation = async (
	db: Database,
	user_id: string,
	installation_id: number,
): Promise<GithubInstallation | null> => {
	const rows = await db
		.select()
		.from(github_installation)
		.where(
			and(
				eq(github_installation.installation_id, installation_id),
				eq(github_installation.user_id, user_id),
				isNull(github_installation.deleted_at),
			),
		);
	return rows[0] ?? null;
};

/** One installation's live repos (removed ones drop out), ordered by repo name. */
export const repos_for_installation = async (
	db: Database,
	user_id: string,
	installation_id: number,
): Promise<Result<GithubRepoSync[], ServiceError>> => {
	const installation = await owned_installation(db, user_id, installation_id);
	if (installation === null) return errors.notFound("github_installation", String(installation_id));
	const rows = await db
		.select()
		.from(github_repo_sync)
		.where(and(eq(github_repo_sync.installation_id, installation_id), isNull(github_repo_sync.removed_at)));
	return ok(rows.toSorted((a, b) => a.repo.localeCompare(b.repo)));
};

export type DisconnectOutcome = { installation: GithubInstallation; detached: number };

/**
 * The GitHub settings page for one installation (task 1.8, AD-19) — the ONE
 * helper for both `manage_url` on every installation read and the disconnect
 * response's `uninstall_url`, so the org path can never drift from the user
 * path. The UI never builds GitHub URLs itself.
 */
export const settings_url = (installation: {
	installation_id: number;
	account_type: GithubAccountType;
	account_login: string;
}): string =>
	installation.account_type === "Organization"
		? `https://github.com/organizations/${installation.account_login}/settings/installations/${String(installation.installation_id)}`
		: `https://github.com/settings/installations/${String(installation.installation_id)}`;

/**
 * Devpad-side disconnect (AD-10): unclaim (`user_id`/`claimed_at` cleared)
 * and detach the mirrors — the mirrors become ordinary devpad tasks and the
 * issue links are kept. Nothing is uninstalled on GitHub; the route answers
 * with the GitHub settings URL where the real uninstall happens.
 */
export const disconnect = async (
	db: Database,
	user_id: string,
	installation_id: number,
): Promise<Result<DisconnectOutcome, ServiceError>> => {
	const installation = await owned_installation(db, user_id, installation_id);
	if (installation === null) return errors.notFound("github_installation", String(installation_id));
	const updated = await db
		.update(github_installation)
		.set({ user_id: null, claimed_at: null })
		.where(and(eq(github_installation.installation_id, installation_id), eq(github_installation.user_id, user_id)))
		.returning();
	if (updated.length === 0) return errors.notFound("github_installation", String(installation_id));
	const detached = await detach_mirrors(db, { installation_id });
	if (!detached.ok) return detached;
	return ok({ installation: { ...installation, user_id: null, claimed_at: null }, detached: detached.value.detached });
};
