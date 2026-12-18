/**
 * Per-installation reconcile (devpad-inbox task 1.6, AD-9) + claim liveness
 * (task 6.3, AD-23). One fair, bounded sweep per 5-min cron tick:
 *
 * - claim liveness FIRST: at most 10 claimed, live ORGANIZATION
 *   installations whose `membership_checked_at` is NULL or older than 24h,
 *   oldest first, re-verified with the INSTALLATION token (Org Members R).
 *   A rename is resolved by the claimant's numeric GitHub id; admin loss /
 *   not-found / non-active releases the claim; transient errors change
 *   nothing.
 * - selection: repos whose `last_reconciled_at` is older than 60 minutes (or
 *   never reconciled), plus mapped repos still waiting on their open-issue
 *   backfill — at most 5 repos per DEVPAD USER per tick (across all their
 *   installations) and 40 per tick, taken round-robin over users
 *   (oldest-first within each). `due_rows` reads at most 200 rows.
 * - reserve: an installation whose reported rate is under 20% remaining with
 *   a reset still in the future is skipped entirely — never affects other
 *   installations.
 * - per repo: ONE ETag'd `issues_list` (`If-None-Match`); a 304 costs no
 *   quota and writes nothing. At most 3 pages per repo per run; the `since`
 *   cursor and ETag advance only when the run completes fully. A `throttled`
 *   mirror outcome (the per-repo create cap) also leaves the run incomplete.
 * - a 404 from `issues_list` marks the repo removed (like
 *   `installation_repositories.removed`) and detaches its mirrors — the
 *   transfer fallback; a removed repo is never un-removed by a sweep.
 * - PRs are dropped everywhere; unmapped repos only maintain `open_count`.
 *   The mapping resolves through `tenant_project` (AD-22): a project whose
 *   owner is not the installation's claimant is UNMAPPED, never written.
 *
 * Rate accounting: the provider reports `x-ratelimit-*` through its
 * constructor `on_rate` callback (sync). `rate_recorder(db)` collects those
 * notifications into a pending list that the reconcile flow flushes onto the
 * `github_installation` rows itself — the write is awaited here, never
 * fired-and-forgotten inside the callback. App-JWT calls (installation_get)
 * report under `null` and never touch an installation's pool (L6).
 */

import { ok, type Result } from "@f0rbit/corpus";
import { and, asc, eq, isNotNull, isNull, lt, or } from "drizzle-orm";
import type { GithubInstallation, GithubRepoSync, Project } from "@devpad/schema";
import { github_installation, github_repo_sync, user } from "@devpad/schema/database/schema";
import type { Database } from "@devpad/schema/database/types";
import { errors, type ServiceError } from "../errors.js";
import type { GitHubAppError, GitHubAppProvider, GitHubRate, OnRate } from "./app-provider.js";
import { backfill_repo, MAX_PAGES_PER_RUN } from "./backfill.js";
import { to_mirror_issue } from "./map.js";
import { release_claim } from "./installations.js";
import {
	detach_mirrors,
	now_iso,
	upsert_mirror,
	type ClaimedInstallation,
	type MirrorUpsertOutcome,
} from "./mirror.js";
import { tenant_project } from "./repo-map.js";

export const RECONCILE_RESERVE_RATIO = 0.2;
export const RECONCILE_STALE_MINUTES = 60;
/** Task 6.3 (L8) — the per-installation cap became a per-DEVPAD-USER cap:
 * at most 5 repos per user per tick across ALL their installations. */
export const RECONCILE_MAX_REPOS_PER_USER = 5;
export const RECONCILE_MAX_REPOS_PER_TICK = 40;
/** Task 6.3 — `due_rows` reads at most this many rows per tick (D1-safe). */
export const RECONCILE_DUE_ROWS_LIMIT = 200;
/** Task 6.3 (AD-23) — org-admin re-check budget and cadence. */
export const MEMBERSHIP_CHECKS_PER_TICK = 10;
export const MEMBERSHIP_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** AD-26 — the mirror-create cap when the config (task 6.6) hasn't set one. */
export const DEFAULT_MIRROR_CREATE_CAP_PER_REPO_HOUR = 30;

// ---------------------------------------------------------------------------
// rate recording
// ---------------------------------------------------------------------------

export type RateRecorder = {
	on_rate: OnRate;
	/** Writes every rate triple collected since the last flush onto the installation rows. */
	flush: () => Promise<Result<{ recorded: number }, ServiceError>>;
};

/** The `on_rate` implementation callers hand the provider at construction. */
export const rate_recorder = (db: Database): RateRecorder => {
	const pending: Array<{ installation_id: string; rate: GitHubRate }> = [];
	return {
		on_rate: (installation_id, rate) => {
			pending.push({ installation_id, rate });
		},
		flush: async () => {
			const batch = pending.splice(0, pending.length);
			for (const { installation_id, rate } of batch) {
				// Absent headers (−1) carry no information — keep the previous state.
				if (rate.remaining < 0 || rate.limit < 0) continue;
				await db
					.update(github_installation)
					.set({
						rate_remaining: rate.remaining,
						rate_limit: rate.limit,
						rate_reset_at: rate.reset > 0 ? new Date(rate.reset * 1000).toISOString() : null,
					})
					.where(eq(github_installation.installation_id, Number(installation_id)));
			}
			return ok({ recorded: batch.length });
		},
	};
};

// ---------------------------------------------------------------------------
// the tick
// ---------------------------------------------------------------------------

export type ReconcileReport = {
	repos_reconciled: number;
	/** Mirror writes made this tick (created/updated/reattached, no-ops excluded). */
	issues_upserted: number;
	not_modified: number;
	backfills_completed: number;
	failures: number;
	skipped_installations: number;
	/** Task 6.3 — org membership re-checks performed this tick. */
	membership_checks: number;
	/** Task 6.3 — claims released this tick; the cron emits one pulse
	 * `github_claim_released` warning per entry (id + reason, no logins). */
	claims_released: Array<{ installation_id: number; reason: "membership_lost" }>;
	/** Task 6.3 — repos marked removed by a `issues_list` 404 this tick. */
	repos_removed: number;
};

type RepoRow = { sync: GithubRepoSync; installation: GithubInstallation };

/** One user's per-tick share: rows may span several of their installations. */
type Queue = {
	user_id: string;
	items: Array<{ sync: GithubRepoSync; installation: GithubInstallation }>;
	taken: number;
};

export const reconcile_tick = async (
	db: Database,
	provider: GitHubAppProvider,
	now: Date,
	rate_sink?: RateRecorder,
	create_cap: number = DEFAULT_MIRROR_CREATE_CAP_PER_REPO_HOUR,
): Promise<Result<ReconcileReport, ServiceError>> => {
	const report: ReconcileReport = {
		repos_reconciled: 0,
		issues_upserted: 0,
		not_modified: 0,
		backfills_completed: 0,
		failures: 0,
		skipped_installations: 0,
		membership_checks: 0,
		claims_released: [],
		repos_removed: 0,
	};

	await check_claim_liveness(db, provider, now, report);

	const rows = await due_rows(db, now);
	const queues = selection_queues(rows, now, report);
	// Round-robin over USERS: one repo per user per pass, so one busy tenant
	// can't consume the whole tick budget while another starves (L8).
	for (let progressed = true; progressed; ) {
		progressed = false;
		for (const queue of queues) {
			if (queue.items.length === 0 || queue.taken >= RECONCILE_MAX_REPOS_PER_USER) continue;
			if (report.repos_reconciled >= RECONCILE_MAX_REPOS_PER_TICK) return ok(report);
			const item = queue.items.shift();
			if (item === undefined) continue;
			queue.taken += 1;
			progressed = true;
			await run_one_repo(db, provider, item.installation, item.sync, now, rate_sink, create_cap, report);
		}
	}
	return ok(report);
};

const due_rows = async (db: Database, now: Date): Promise<RepoRow[]> => {
	const cutoff = new Date(now.getTime() - RECONCILE_STALE_MINUTES * 60 * 1000).toISOString();
	return db
		.select({ sync: github_repo_sync, installation: github_installation })
		.from(github_repo_sync)
		.innerJoin(github_installation, eq(github_repo_sync.installation_id, github_installation.installation_id))
		.where(
			and(
				isNull(github_repo_sync.removed_at),
				isNull(github_installation.deleted_at),
				isNull(github_installation.suspended_at),
				isNotNull(github_installation.user_id),
				or(
					isNull(github_repo_sync.last_reconciled_at),
					lt(github_repo_sync.last_reconciled_at, cutoff),
					and(isNull(github_repo_sync.backfilled_at), isNotNull(github_repo_sync.project_id)),
				),
			),
		)
		.limit(RECONCILE_DUE_ROWS_LIMIT);
};

// ---------------------------------------------------------------------------
// claim liveness (task 6.3, AD-23 — re-eval bug 4)
// ---------------------------------------------------------------------------

type MembershipOutcome = { kind: "verified" } | { kind: "lost" } | { kind: "rename_or_lost" } | { kind: "transient" };

/** 5xx, rate limits, network failures and auth/config trouble NEVER change
 * state — the check retries next tick. Only GitHub's own `not_found`
 * (after rename resolution) decides an unclaim. */
const is_transient_membership_error = (error: GitHubAppError): boolean => error.kind !== "not_found";

const evaluate_membership = async (
	provider: GitHubAppProvider,
	installation_id: string,
	org: string,
	login: string,
): Promise<MembershipOutcome> => {
	const result = await provider.org_membership_via_installation(installation_id, org, login);
	if (!result.ok)
		return is_transient_membership_error(result.error) ? { kind: "transient" } : { kind: "rename_or_lost" };
	return result.value.role === "admin" && result.value.state === "active" ? { kind: "verified" } : { kind: "lost" };
};

type MembershipDueRow = { installation: GithubInstallation; github_id: number | null };

/** Claimed, live ORGANIZATION installations due for a re-check, oldest first
 * (SQLite orders NULLs first with ASC — a never-checked claim is the most due). */
const membership_due_rows = async (db: Database, now: Date): Promise<MembershipDueRow[]> => {
	const cutoff = new Date(now.getTime() - MEMBERSHIP_CHECK_INTERVAL_MS).toISOString();
	return db
		.select({ installation: github_installation, github_id: user.github_id })
		.from(github_installation)
		.innerJoin(user, eq(github_installation.user_id, user.id))
		.where(
			and(
				isNull(github_installation.deleted_at),
				isNull(github_installation.suspended_at),
				isNotNull(github_installation.user_id),
				eq(github_installation.account_type, "Organization"),
				or(isNull(github_installation.membership_checked_at), lt(github_installation.membership_checked_at, cutoff)),
			),
		)
		.orderBy(asc(github_installation.membership_checked_at))
		.limit(MEMBERSHIP_CHECKS_PER_TICK);
};

const check_claim_liveness = async (
	db: Database,
	provider: GitHubAppProvider,
	now: Date,
	report: ReconcileReport,
): Promise<void> => {
	const rows = await membership_due_rows(db, now);
	for (const { installation, github_id } of rows) {
		report.membership_checks += 1;
		const outcome = await check_one_membership(db, provider, installation, github_id, now);
		if (outcome === "released") {
			report.claims_released.push({ installation_id: installation.installation_id, reason: "membership_lost" });
		}
	}
};

const check_one_membership = async (
	db: Database,
	provider: GitHubAppProvider,
	installation: GithubInstallation,
	github_id: number | null,
	now: Date,
): Promise<"released" | "kept"> => {
	const installation_id = String(installation.installation_id);
	const org = installation.account_login;

	const verify = async (login: string): Promise<MembershipOutcome> =>
		evaluate_membership(provider, installation_id, org, login);

	let outcome: MembershipOutcome | null = null;
	let login_used: string | null = null;
	if (installation.claimed_login !== null) {
		outcome = await verify(installation.claimed_login);
		login_used = installation.claimed_login;
		if (outcome.kind === "verified") {
			await stamp_membership(db, installation.installation_id, now, login_used);
			return "kept";
		}
		if (outcome.kind === "lost") return release_lost_claim(db, installation);
		if (outcome.kind === "transient") return "kept";
	}

	// `rename_or_lost` (or a never-checked row with no claimed_login):
	// resolve the claimant's CURRENT login by the numeric GitHub id FIRST,
	// so a rename is never mistaken for leaving the org.
	if (github_id === null) return "kept";
	const resolved = await provider.user_by_id(installation_id, github_id);
	if (!resolved.ok) {
		// The claimant's GitHub account is gone — the claim cannot belong to
		// anyone anymore. Any other error (network/5xx) is transient.
		if (resolved.error.kind === "not_found") return release_lost_claim(db, installation);
		return "kept";
	}
	const current_login = resolved.value.login;
	if (current_login === login_used) {
		// Same login, and (for the claimed_login path) the membership 404'd:
		// the claimant really is not in the org.
		if (outcome !== null) return release_lost_claim(db, installation);
		// A never-checked row whose claimed_login was NULL: we just resolved
		// the login — verify with it now.
		const fresh = await verify(current_login);
		if (fresh.kind === "verified") {
			await stamp_membership(db, installation.installation_id, now, current_login);
			return "kept";
		}
		if (fresh.kind === "lost") return release_lost_claim(db, installation);
		return "kept";
	}

	// The login changed — a rename. Retry ONCE with the new login.
	const retry = await verify(current_login);
	if (retry.kind === "verified") {
		await stamp_membership(db, installation.installation_id, now, current_login);
		return "kept";
	}
	if (retry.kind === "lost") return release_lost_claim(db, installation);
	return "kept";
};

const stamp_membership = async (db: Database, installation_id: number, now: Date, login: string): Promise<void> => {
	await db
		.update(github_installation)
		.set({ membership_checked_at: now.toISOString(), claimed_login: login })
		.where(eq(github_installation.installation_id, installation_id));
};

/** AD-23 — unclaim, never suspend: a dead claim would block every other
 * admin from claiming (`installation_already_claimed`). `release_claim`
 * unclaims, detaches the mirrors and clears every sync mapping in one
 * atomic write. */
const release_lost_claim = async (db: Database, installation: GithubInstallation): Promise<"released" | "kept"> => {
	const result = await release_claim(db, installation.installation_id, "membership_lost");
	if (!result.ok) {
		// A DB failure leaves the claim standing — the next tick re-checks.
		return "kept";
	}
	return "released";
};

/**
 * Fair round-robin over USERS: rows ordered by their oldest due repo, then
 * one repo taken from each user's queue per pass until the per-user cap or
 * the per-tick cap stops the drain. The per-installation rate reserve still
 * skips whole installations.
 */
const selection_queues = (rows: RepoRow[], now: Date, report: ReconcileReport): Queue[] => {
	const due = rows.toSorted((a, b) => (a.sync.last_reconciled_at ?? "").localeCompare(b.sync.last_reconciled_at ?? ""));
	const queues: Queue[] = [];
	const skipped = new Set<number>();
	for (const row of due) {
		if (under_reserve(row.installation, now)) {
			if (!skipped.has(row.installation.installation_id)) {
				skipped.add(row.installation.installation_id);
				report.skipped_installations += 1;
			}
			continue;
		}
		const user_id = row.installation.user_id;
		if (user_id === null) continue;
		const index = queues.findIndex((queue) => queue.user_id === user_id);
		const item = { sync: row.sync, installation: row.installation };
		if (index === -1) {
			queues.push({ user_id, items: [item], taken: 0 });
		} else {
			queues[index].items.push(item);
		}
	}
	return queues;
};

/** Under 20% remaining with a reset still in the future → skip until then. */
const under_reserve = (installation: GithubInstallation, now: Date): boolean => {
	if (installation.rate_limit === null || installation.rate_remaining === null) return false;
	if (installation.rate_limit <= 0) return false;
	if (installation.rate_remaining / installation.rate_limit >= RECONCILE_RESERVE_RATIO) return false;
	if (installation.rate_reset_at === null) return false;
	const reset = Date.parse(installation.rate_reset_at);
	return !Number.isNaN(reset) && reset > now.getTime();
};

const run_one_repo = async (
	db: Database,
	provider: GitHubAppProvider,
	installation: GithubInstallation,
	row: GithubRepoSync,
	now: Date,
	rate_sink: RateRecorder | undefined,
	create_cap: number,
	report: ReconcileReport,
): Promise<void> => {
	report.repos_reconciled += 1;
	if (installation.user_id === null) {
		report.failures += 1;
		return;
	}
	const claimed: ClaimedInstallation = { ...installation, user_id: installation.user_id };
	const project_row = await mapped_project(db, installation, row.project_id);

	if (row.backfilled_at === null && row.project_id !== null) {
		const result = await backfill_repo(db, provider, claimed, row, project_row, now);
		if (!result.ok) {
			report.failures += 1;
			return;
		}
		report.issues_upserted += result.value.issues_processed;
		report.failures += result.value.mirror_failures;
		if (result.value.kind === "failed") report.failures += 1;
		if (result.value.kind === "completed") report.backfills_completed += 1;
		if (result.value.kind === "removed") report.repos_removed += 1;
	} else {
		const sweep = await sweep_repo(db, provider, claimed, row, project_row, now, create_cap);
		if (!sweep.ok) {
			report.failures += 1;
			return;
		}
		report.issues_upserted += sweep.value.issues_upserted;
		report.failures += sweep.value.mirror_failures;
		if (sweep.value.kind === "not_modified") report.not_modified += 1;
		if (sweep.value.kind === "removed") report.repos_removed += 1;
	}
	const flushed = await rate_sink?.flush();
	if (flushed !== undefined && !flushed.ok) report.failures += 1;
};

/**
 * AD-22 (H3) — the mapping resolves through `tenant_project`: a project that
 * is missing, deleted, or owned by someone other than the installation's
 * claimant is UNMAPPED. A mismatched row is never written into.
 */
const mapped_project = async (
	db: Database,
	installation: GithubInstallation,
	project_id: string | null,
): Promise<Project | null> => {
	if (project_id === null || installation.user_id === null) return null;
	return tenant_project(
		db,
		{ installation_id: installation.installation_id, user_id: installation.user_id },
		project_id,
	);
};

// ---------------------------------------------------------------------------
// the incremental sweep (one ETag'd list, ≤ 3 pages)
// ---------------------------------------------------------------------------

type SweepOutcome = {
	kind: "not_modified" | "completed" | "incomplete" | "failed" | "removed";
	issues_upserted: number;
	mirror_failures: number;
};

/**
 * A 404 from `issues_list` means the repo is gone from this installation
 * (deleted, or transferred to an installation we don't hold). Mark it
 * removed — exactly like `installation_repositories.removed` — and detach
 * its mirrors (the transfer fallback). Never un-removes anything (M1).
 */
const mark_repo_removed = async (
	db: Database,
	row: GithubRepoSync,
): Promise<Result<{ detached: number }, ServiceError>> => {
	await db.update(github_repo_sync).set({ removed_at: now_iso() }).where(eq(github_repo_sync.repo_id, row.repo_id));
	return detach_mirrors(db, { installation_id: row.installation_id, repo_id: row.repo_id });
};

const sweep_repo = async (
	db: Database,
	provider: GitHubAppProvider,
	installation: ClaimedInstallation,
	row: GithubRepoSync,
	project_row: Project | null,
	now: Date,
	create_cap: number,
): Promise<Result<SweepOutcome, ServiceError>> => {
	const iso = now.toISOString();
	const mapped = project_row !== null;
	const base_query = mapped
		? { repo: row.repo, state: "all" as const, since: row.since ?? undefined, etag: row.etag ?? undefined }
		: { repo: row.repo, state: "open" as const, etag: row.etag ?? undefined };

	let page = 1;
	let pages_run = 0;
	let issues_upserted = 0;
	let mirror_failures = 0;
	let open_seen = 0;
	let max_updated: string | null = null;
	let page1_etag: string | null = null;
	let throttled = false;

	while (pages_run < MAX_PAGES_PER_RUN) {
		// The stored ETag validates the page-1 request only.
		const result = await provider.issues_list(String(installation.installation_id), {
			...base_query,
			etag: page === 1 ? base_query.etag : undefined,
			page,
		});
		if (!result.ok) {
			if (result.error.kind === "not_found") {
				const removed = await mark_repo_removed(db, row);
				if (!removed.ok) return removed;
				return ok({ kind: "removed", issues_upserted, mirror_failures });
			}
			return ok({ kind: "failed", issues_upserted, mirror_failures });
		}
		const list = result.value;
		if ("not_modified" in list) {
			// Zero writes, zero cursor movement — the stored ETag stays valid for
			// the same request next tick, and it cost no quota.
			await db
				.update(github_repo_sync)
				.set({ last_reconciled_at: iso })
				.where(eq(github_repo_sync.repo_id, row.repo_id));
			return ok({ kind: "not_modified", issues_upserted, mirror_failures });
		}

		const { issues, etag, next_page } = list;
		if (page === 1) page1_etag = etag;
		for (const issue of issues) {
			if (issue.is_pull_request) continue;
			if (issue.state === "open") open_seen += 1;
			if (max_updated === null || issue.updated_at > max_updated) max_updated = issue.updated_at;
			if (!mapped) continue;
			const mirror_result = await upsert_mirror(
				db,
				installation,
				to_mirror_issue(issue, { repo_id: row.repo_id, repo: row.repo }),
				project_row,
				{ origin: "reconcile", create_cap },
			);
			if (!mirror_result.ok) {
				mirror_failures += 1;
				continue;
			}
			const outcome = mirror_result.value;
			if (is_mirror_write(outcome.kind)) {
				issues_upserted += 1;
			} else if (MIRROR_THROTTLED_KINDS.has(outcome.kind)) {
				// AD-26 — beyond the per-repo create cap the issue is counted,
				// not lost: the run stays incomplete so the cursor (and the
				// ETag) does not advance, and the next tick re-lists them.
				throttled = true;
			}
		}

		pages_run += 1;
		if (next_page === null && !throttled) {
			await db
				.update(github_repo_sync)
				.set({
					etag: page1_etag,
					last_reconciled_at: iso,
					// The `since` cursor advances only on a fully-completed run; an
					// open-only complete listing maintains the digest count instead.
					...(mapped ? { since: max_updated ?? iso } : { open_count: open_seen }),
				})
				.where(eq(github_repo_sync.repo_id, row.repo_id));
			return ok({ kind: "completed", issues_upserted, mirror_failures });
		}
		if (next_page === null) break;
		page = next_page;
	}

	// Ran out of pages before the listing finished (or a throttled outcome
	// left issues unmapped): the run did NOT complete, so neither `since` nor
	// the ETag may advance — next tick re-lists the same window (mirror
	// upserts are idempotent) and keeps draining.
	return ok({ kind: "incomplete", issues_upserted, mirror_failures });
};

/**
 * The mirror outcome vocabulary, centred here as runtime sets: this
 * worktree's `MirrorUpsertOutcome` predates task 6.2's widened union
 * (`reattached`/`superseded_created`/`throttled`), so direct literal
 * comparisons against the not-yet-existing kinds are compile errors until
 * the branches integrate. Set membership is correct in both worlds.
 */
const MIRROR_WRITE_KINDS: ReadonlySet<string> = new Set(["created", "updated", "reattached", "superseded_created"]);
const MIRROR_THROTTLED_KINDS: ReadonlySet<string> = new Set(["throttled"]);

const is_mirror_write = (kind: MirrorUpsertOutcome["kind"]): boolean => MIRROR_WRITE_KINDS.has(kind);

// ---------------------------------------------------------------------------
// single-repo entry (the `POST /github/repos/:repo_id/sync` seam, task 1.5)
// ---------------------------------------------------------------------------

export const reconcile_single_repo = async (
	db: Database,
	provider: GitHubAppProvider,
	repo_id: number,
	now: Date,
	rate_sink?: RateRecorder,
	create_cap: number = DEFAULT_MIRROR_CREATE_CAP_PER_REPO_HOUR,
): Promise<Result<ReconcileReport, ServiceError>> => {
	const report: ReconcileReport = {
		repos_reconciled: 0,
		issues_upserted: 0,
		not_modified: 0,
		backfills_completed: 0,
		failures: 0,
		skipped_installations: 0,
		membership_checks: 0,
		claims_released: [],
		repos_removed: 0,
	};
	const sync_rows = await db.select().from(github_repo_sync).where(eq(github_repo_sync.repo_id, repo_id));
	if (sync_rows.length === 0) return errors.notFound("github_repo_sync", String(repo_id));
	const row = sync_rows[0];

	const installation_rows = await db
		.select()
		.from(github_installation)
		.where(eq(github_installation.installation_id, row.installation_id));
	if (
		installation_rows.length === 0 ||
		installation_rows[0].deleted_at !== null ||
		installation_rows[0].user_id === null ||
		installation_rows[0].suspended_at !== null
	) {
		return errors.forbidden(`installation ${String(row.installation_id)} is not active`);
	}
	const installation = installation_rows[0];

	// M1 (task 6.3) — a manual sync NEVER un-removes a repo: only
	// `installation_repositories.added` brings a repo back. The route maps
	// this typed error to 409 (task 6.4).
	if (row.removed_at !== null) return errors.repoRemoved();

	await run_one_repo(db, provider, installation, row, now, rate_sink, create_cap, report);
	const flushed = await rate_sink?.flush();
	if (flushed !== undefined && !flushed.ok) report.failures += 1;
	return ok(report);
};
