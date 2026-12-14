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
import { and, eq, isNull } from "drizzle-orm";
import type { GithubInstallation } from "@devpad/schema";
import { GITHUB_ACCOUNT_TYPES, github_installation, github_repo_sync } from "@devpad/schema/database/schema";
import type { Database } from "@devpad/schema/database/types";
import { createLogger } from "../../utils/logger.js";
import type { ServiceError } from "../errors.js";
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

		const existing = await select_installation_any(db, installation.id);
		if (existing === null) {
			await db.insert(github_installation).values({
				installation_id: installation.id,
				user_id: null,
				account_id: installation.account.id,
				account_login: installation.account.login,
				account_type: account_type.data,
				repository_selection: z.enum(["all", "selected"]).catch("selected").parse(installation.repository_selection),
				permissions: installation.permissions ?? {},
			});
		} else {
			// Re-delivery / re-setup: refresh the GitHub-side facts, keep the claim.
			await db
				.update(github_installation)
				.set({
					account_id: installation.account.id,
					account_login: installation.account.login,
					account_type: account_type.data,
					repository_selection: z.enum(["all", "selected"]).catch("selected").parse(installation.repository_selection),
					permissions: installation.permissions ?? {},
				})
				.where(eq(github_installation.installation_id, installation.id));
		}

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
