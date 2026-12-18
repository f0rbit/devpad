/**
 * Installation lifecycle (devpad-inbox task 1.5, AD-1/AD-10/AD-22). The
 * fixed contract task 1.6's webhook dispatch builds on:
 *
 * - `resolve(db, installation_id)` → claimed | unclaimed | suspended |
 *   deleted | unknown, with the row when it exists.
 * - `apply_installation_event(db, provider, payload)` — Zod-parses the raw
 *   webhook payload and applies `installation` (created/deleted/suspend/
 *   unsuspend/new_permissions_accepted), `installation_repositories`
 *   (added/removed, both state-checked) and the repo-level `repository`
 *   (renamed/transferred) events.
 *
 * Phase 6 (AD-22): every sync-row write goes through `bind_repo_sync` (the
 * ONE upsert — a reinstall or transfer moves the row to the live
 * installation and drops the previous claimant's mapping); `repository.
 * transferred` is a handled lifecycle action; removal is idempotent and
 * state-checked so a replayed `removed` event is a typed no-op (L3); claim
 * release (`release_claim`) detaches mirrors and clears every sync row's
 * claim-scoped mapping in one atomic unit.
 *
 * Claiming is task 1.5's install-claim flow (`install_claim.verify_and_claim`);
 * `installation.created` only ever upserts an UNCLAIMED row — it never
 * overwrites an existing claim, and (fairness, 6.3) never pages the
 * provider's repo list for an unclaimed row.
 */

import { ok, type Result } from "@f0rbit/corpus";
import { z } from "zod";
import { and, count, eq, inArray, isNotNull, isNull, lt, sql, sum } from "drizzle-orm";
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
import { run_atomic } from "../graph/atomic.js";
import type { GitHubAppProvider } from "./app-provider.js";
import { detach_mirrors, now_iso } from "./mirror.js";
import { bind_repo_sync } from "./repo-map.js";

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

const repo_ref_schema = z.object({
	id: z.number().int().positive(),
	name: z.string(),
	full_name: z.string(),
	// Present on installation repo payloads; absent ones stay "unknown".
	private: z.boolean().nullish(),
});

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
	repository: repo_ref_schema.extend({
		// `repository.transferred` carries the NEW owner; the rename path
		// ignores it.
		owner: z.object({ login: z.string() }).nullish(),
	}),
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
			const released = await release_claim(db, installation.id, "uninstalled");
			if (!released.ok) return released;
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

/** AD-10 + 6.3 fairness — payload repos are seeded for any row (bookkeeping), but `GET /installation/repositories` is paged only for a CLAIMED row; unclaimed rows are inert, and the claim re-seeds at claim time. Best effort: a provider failure skips seeding; `repo_map.resolve` re-seeds per event later. */
const seed_created_repos = async (
	db: Database,
	provider: GitHubAppProvider,
	installation_id: number,
	selection: string,
	payload_repos: Array<{ id: number; name: string; full_name: string; private?: boolean | null }> | undefined,
): Promise<void> => {
	if (payload_repos !== undefined) {
		for (const repo of payload_repos) {
			await bind_repo_sync(db, {
				repo_id: repo.id,
				repo: repo.full_name,
				installation_id,
				private: repo.private ?? null,
			});
		}
		return;
	}
	if (selection !== "all") return;
	const row = await select_installation(db, installation_id);
	if (row === null || row.user_id === null) return;
	const repos = await provider.installation_repos(String(installation_id));
	if (!repos.ok) {
		// Degrades visibly: `repo_map.resolve` re-seeds per event, but ops should see it.
		log.warn("installation repo seed skipped — provider failed", { installation_id, error: repos.error });
		return;
	}
	for (const repo of repos.value) {
		await bind_repo_sync(db, {
			repo_id: repo.id,
			repo: repo.full_name,
			installation_id,
			private: repo.private ?? null,
		});
	}
};

// ---------------------------------------------------------------------------
// claim release + purge (AD-22/AD-23 contracts, task 6.2)
// ---------------------------------------------------------------------------

export type ReleaseReason = "disconnect" | "uninstalled" | "membership_lost";

export type ReleaseOutcome = { released: boolean; detached: number; reason: ReleaseReason };

/**
 * THE claim-release contract (AD-22): clears the claim (`user_id`,
 * `claimed_at`, `claimed_login`, `membership_checked_at`), detaches every
 * active mirror, and clears every sync row's claim-scoped mapping and
 * cursors — all in one `run_atomic`. `disconnect`, `installation.deleted`
 * and a lost org-membership re-check (6.3) all call it. Idempotent: an
 * already-unclaimed row only detaches.
 */
export const release_claim = async (
	db: Database,
	installation_id: number,
	reason: ReleaseReason,
): Promise<Result<ReleaseOutcome, ServiceError>> =>
	run_atomic(db, async (): Promise<Result<ReleaseOutcome, ServiceError>> => {
		const updated = await db
			.update(github_installation)
			.set({ user_id: null, claimed_at: null, claimed_login: null, membership_checked_at: null })
			.where(
				and(
					eq(github_installation.installation_id, installation_id),
					isNull(github_installation.deleted_at),
					isNotNull(github_installation.user_id),
				),
			)
			.returning({ installation_id: github_installation.installation_id });
		const detached = await detach_mirrors(db, { installation_id });
		if (!detached.ok) return detached;
		await db
			.update(github_repo_sync)
			.set({ project_id: null, etag: null, since: null, backfilled_at: null, backfill_page: null })
			.where(eq(github_repo_sync.installation_id, installation_id));
		return ok({ released: updated.length > 0, detached: detached.value.detached, reason });
	});

export const UNCLAIMED_INSTALLATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * 6.3's cron calls this once per tick: unclaimed rows are inert bookkeeping,
 * and rows GitHub's `installation.created` created for strangers must not
 * persist forever. Rows that ever carried a mirror are kept — detached
 * `task_issue` rows reference the installation and keep their history.
 */
export const purge_unclaimed = async (db: Database, now: Date): Promise<Result<{ purged: number }, ServiceError>> => {
	const cutoff = new Date(now.getTime() - UNCLAIMED_INSTALLATION_TTL_MS).toISOString();
	const purged = await db
		.delete(github_installation)
		.where(
			and(
				isNull(github_installation.user_id),
				lt(github_installation.created_at, cutoff),
				sql`NOT EXISTS (SELECT 1 FROM task_issue WHERE task_issue.installation_id = ${github_installation.installation_id})`,
			),
		)
		.returning({ installation_id: github_installation.installation_id });
	return ok({ purged: purged.length });
};

// ---------------------------------------------------------------------------
// `installation_repositories` + repo-level `repository` events
// ---------------------------------------------------------------------------

type RepositoriesEvent = z.infer<typeof installation_repositories_schema>;
type RepositoryEvent = z.infer<typeof repository_event_schema>;

/**
 * `installation_repositories.added` rebinds through `bind_repo_sync` (a
 * reinstall moves the row and drops the old mapping) and un-removes rows
 * this installation had removed. `removed` is STATE-CHECKED and idempotent
 * (L3): it acts only when the row is still bound to THIS installation and
 * not already removed — a replayed removal is a typed no-op.
 */
const apply_repositories_event = async (
	db: Database,
	payload: RepositoriesEvent,
): Promise<Result<InstallationEventOutcome, InstallationEventError>> => {
	const existing = await select_installation(db, payload.installation.id);
	if (existing === null) return ok({ status: "ignored", reason: "unknown_installation" });

	if (payload.action === "added") {
		for (const repo of payload.repositories_added) {
			await bind_repo_sync(db, {
				repo_id: repo.id,
				repo: repo.full_name,
				installation_id: payload.installation.id,
				private: repo.private ?? null,
			});
			await db
				.update(github_repo_sync)
				.set({ removed_at: null })
				.where(
					and(
						eq(github_repo_sync.repo_id, repo.id),
						eq(github_repo_sync.installation_id, payload.installation.id),
						sql`${github_repo_sync.removed_at} IS NOT NULL`,
					),
				);
		}
		return ok({ status: "applied", event: "installation_repositories.added" });
	}

	for (const repo of payload.repositories_removed) {
		const rows = await db
			.select({ removed_at: github_repo_sync.removed_at })
			.from(github_repo_sync)
			.where(and(eq(github_repo_sync.repo_id, repo.id), eq(github_repo_sync.installation_id, payload.installation.id)));
		if (rows.length === 0 || rows[0].removed_at !== null) continue;
		await bind_repo_sync(db, {
			repo_id: repo.id,
			repo: repo.full_name,
			installation_id: payload.installation.id,
			private: repo.private ?? null,
		});
		// the removal + its detach are ONE atomic unit — a crash between them
		// rolls both back, so GitHub's retry redoes the whole removal
		const atomic = await run_atomic(db, async (): Promise<Result<null, InstallationEventError>> => {
			await db
				.update(github_repo_sync)
				.set({ removed_at: now_iso() })
				.where(
					and(
						eq(github_repo_sync.repo_id, repo.id),
						eq(github_repo_sync.installation_id, payload.installation.id),
						isNull(github_repo_sync.removed_at),
					),
				);
			const detached = await detach_mirrors(db, { installation_id: payload.installation.id, repo_id: repo.id });
			if (!detached.ok) return detached;
			return ok(null);
		});
		if (!atomic.ok) return atomic;
	}
	return ok({ status: "applied", event: "installation_repositories.removed" });
};

/**
 * Repo-level lifecycle. `renamed` rebinds the name; `transferred` (task
 * 6.2, H2) converges regardless of which installation receives the event:
 *
 * - the sync row still points at the RECEIVING installation and the payload
 *   owner is no longer that installation's account → the repo left: mark it
 *   removed (state-checked, idempotent) and detach the installation's
 *   mirrors for it — same as `installation_repositories.removed`;
 * - the receiving installation differs from the sync row's → take the repo
 *   over (`bind_repo_sync` moves it and drops the old mapping) and detach
 *   every OTHER installation's active mirrors for that repo.
 */
const apply_repository_event = async (
	db: Database,
	payload: RepositoryEvent,
): Promise<Result<InstallationEventOutcome, InstallationEventError>> => {
	if (payload.action !== "renamed" && payload.action !== "transferred") {
		return ok({ status: "ignored", reason: `repository_${payload.action}` });
	}
	const existing = await select_installation(db, payload.installation.id);
	if (existing === null) return ok({ status: "ignored", reason: "unknown_installation" });
	const repository = payload.repository;

	if (payload.action === "renamed") {
		await bind_repo_sync(db, {
			repo_id: repository.id,
			repo: repository.full_name,
			installation_id: payload.installation.id,
			private: repository.private ?? null,
		});
		return ok({ status: "applied", event: "repository.renamed" });
	}

	const rows = await db
		.select({ installation_id: github_repo_sync.installation_id })
		.from(github_repo_sync)
		.where(eq(github_repo_sync.repo_id, repository.id));
	const bound_installation = rows.length === 0 ? null : rows[0].installation_id;
	const owner_login = repository.owner?.login.toLowerCase() ?? null;
	const mine = owner_login !== null && owner_login === existing.account_login.toLowerCase();

	if (bound_installation === payload.installation.id) {
		if (!mine) {
			// the repo left this installation's account: state-checked removal
			// (idempotent — a replayed transfer is a no-op); removal + detach are
			// ONE atomic unit so a crash between them rolls both back
			const atomic = await run_atomic(db, async (): Promise<Result<null, InstallationEventError>> => {
				const removal = await db
					.update(github_repo_sync)
					.set({ removed_at: now_iso() })
					.where(
						and(
							eq(github_repo_sync.repo_id, repository.id),
							eq(github_repo_sync.installation_id, payload.installation.id),
							isNull(github_repo_sync.removed_at),
						),
					)
					.returning({ repo_id: github_repo_sync.repo_id });
				if (removal.length > 0) {
					const detached = await detach_mirrors(db, {
						installation_id: payload.installation.id,
						repo_id: repository.id,
					});
					if (!detached.ok) return detached;
				}
				return ok(null);
			});
			if (!atomic.ok) return atomic;
			return ok({ status: "applied", event: "repository.transferred" });
		}
		await bind_repo_sync(db, {
			repo_id: repository.id,
			repo: repository.full_name,
			installation_id: payload.installation.id,
			private: repository.private ?? null,
		});
		return ok({ status: "applied", event: "repository.transferred" });
	}

	// The receiving installation differs from the sync row's: take the repo
	// over ONLY when the payload says it now belongs to THIS installation's
	// account — a stale delivery from the sending installation is a no-op.
	if (!mine) return ok({ status: "ignored", reason: "repository_transferred_not_receiver" });
	await bind_repo_sync(db, {
		repo_id: repository.id,
		repo: repository.full_name,
		installation_id: payload.installation.id,
		private: repository.private ?? null,
	});
	const detached = await detach_mirrors(db, { repo_id: repository.id, not_installation_id: payload.installation.id });
	if (!detached.ok) return detached;
	return ok({ status: "applied", event: "repository.transferred" });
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
	if (rows.length === 0) return null;
	return rows[0];
};

/** Includes deleted rows — the `created` branch must never collide with a tombstone PK. */
const select_installation_any = async (db: Database, installation_id: number): Promise<GithubInstallation | null> => {
	const rows = await db
		.select()
		.from(github_installation)
		.where(eq(github_installation.installation_id, installation_id));
	if (rows.length === 0) return null;
	return rows[0];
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
	if (rows.length === 0) return null;
	return rows[0];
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

export type DisconnectOutcome = { installation: GithubInstallation; detached: number; released: boolean };

/**
 * Devpad-side disconnect (AD-10/AD-22): `release_claim` unclaims, detaches
 * the mirrors and clears every sync row's mapping — the mirrors become
 * ordinary devpad tasks and the issue links are kept. Nothing is uninstalled
 * on GitHub; the route answers with the GitHub settings URL where the real
 * uninstall happens.
 */
export const disconnect = async (
	db: Database,
	user_id: string,
	installation_id: number,
): Promise<Result<DisconnectOutcome, ServiceError>> => {
	const installation = await owned_installation(db, user_id, installation_id);
	if (installation === null) return errors.notFound("github_installation", String(installation_id));
	const released = await release_claim(db, installation_id, "disconnect");
	if (!released.ok) return released;
	return ok({
		installation: { ...installation, user_id: null, claimed_at: null, claimed_login: null },
		detached: released.value.detached,
		released: released.value.released,
	});
};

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
