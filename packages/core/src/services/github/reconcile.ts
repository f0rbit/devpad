/**
 * Per-installation reconcile (devpad-inbox task 1.6, AD-9). One fair, bounded
 * sweep per 5-min cron tick:
 *
 * - selection: repos whose `last_reconciled_at` is older than 60 minutes (or
 *   never reconciled), plus mapped repos still waiting on their open-issue
 *   backfill — at most 5 repos per installation and 40 per tick, taken
 *   round-robin across installations (oldest-first within each).
 * - reserve: an installation whose reported rate is under 20% remaining with
 *   a reset still in the future is skipped entirely — never affects other
 *   installations.
 * - per repo: ONE ETag'd `issues_list` (`If-None-Match`); a 304 costs no
 *   quota and writes nothing. At most 3 pages per repo per run; the `since`
 *   cursor and ETag advance only when the run completes fully.
 * - PRs are dropped everywhere; unmapped repos only maintain `open_count`.
 *
 * Rate accounting: the provider reports `x-ratelimit-*` through its
 * constructor `on_rate` callback (sync). `rate_recorder(db)` collects those
 * notifications into a pending list that the reconcile flow flushes onto the
 * `github_installation` rows itself — the write is awaited here, never
 * fired-and-forgotten inside the callback.
 */

import { ok, type Result } from "@f0rbit/corpus";
import { and, eq, isNotNull, isNull, lt, or } from "drizzle-orm";
import type { GithubInstallation, GithubRepoSync, Project } from "@devpad/schema";
import { github_installation, github_repo_sync } from "@devpad/schema/database/schema";
import type { Database } from "@devpad/schema/database/types";
import { errors, type ServiceError } from "../errors.js";
import type { GitHubAppProvider, GitHubRate, OnRate } from "./app-provider.js";
import { backfill_repo, MAX_PAGES_PER_RUN } from "./backfill.js";
import { to_mirror_issue } from "./map.js";
import { MIRROR_CREATE_CAP_DEFAULT, upsert_mirror, type MirrorUpsertOutcome } from "./mirror.js";
import { tenant_project } from "./repo-map.js";

export const RECONCILE_RESERVE_RATIO = 0.2;
export const RECONCILE_STALE_MINUTES = 60;
export const RECONCILE_MAX_REPOS_PER_INSTALLATION = 5;
export const RECONCILE_MAX_REPOS_PER_TICK = 40;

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
	/** Mirror writes made this tick (created/updated, no-ops excluded). */
	issues_upserted: number;
	not_modified: number;
	backfills_completed: number;
	failures: number;
	skipped_installations: number;
};

type RepoRow = { sync: GithubRepoSync; installation: GithubInstallation };

type Queue = { installation: GithubInstallation; repos: GithubRepoSync[]; taken: number };

export const reconcile_tick = async (
	db: Database,
	provider: GitHubAppProvider,
	now: Date,
	rate_sink?: RateRecorder,
	opts?: { create_cap?: number },
): Promise<Result<ReconcileReport, ServiceError>> => {
	const create_cap = opts?.create_cap ?? MIRROR_CREATE_CAP_DEFAULT;
	const report: ReconcileReport = {
		repos_reconciled: 0,
		issues_upserted: 0,
		not_modified: 0,
		backfills_completed: 0,
		failures: 0,
		skipped_installations: 0,
	};

	const rows = await due_rows(db, now);
	const queues = selection_queues(rows, now, report);
	// Round-robin: one repo per installation per pass, so a single busy (or
	// persistently failing) installation can't consume the whole tick budget.
	for (let progressed = true; progressed; ) {
		progressed = false;
		for (const queue of queues) {
			if (queue.repos.length === 0 || queue.taken >= RECONCILE_MAX_REPOS_PER_INSTALLATION) continue;
			if (report.repos_reconciled >= RECONCILE_MAX_REPOS_PER_TICK) return ok(report);
			const row = queue.repos.shift();
			if (row === undefined) continue;
			queue.taken += 1;
			progressed = true;
			await run_one_repo(db, provider, queue.installation, row, now, rate_sink, report, create_cap);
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
		);
};

/**
 * Fair round-robin: installations ordered by their oldest due repo, then one
 * repo taken from each installation per pass until the per-installation cap
 * or the per-tick cap stops the drain.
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
		const index = by_installation_index(queues, row.installation.installation_id);
		if (index === undefined) {
			queues.push({ installation: row.installation, repos: [row.sync], taken: 0 });
		} else {
			queues[index].repos.push(row.sync);
		}
	}
	return queues;
};

const by_installation_index = (queues: Queue[], installation_id: number): number | undefined => {
	const index = queues.findIndex((queue) => queue.installation.installation_id === installation_id);
	return index === -1 ? undefined : index;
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
	report: ReconcileReport,
	create_cap: number,
): Promise<void> => {
	report.repos_reconciled += 1;
	if (installation.user_id === null) return;
	const project_row = await mapped_project(db, installation, row.project_id);

	if (row.backfilled_at === null && row.project_id !== null) {
		const result = await backfill_repo(db, provider, installation, row, project_row, now);
		if (!result.ok) {
			report.failures += 1;
			return;
		}
		report.issues_upserted += result.value.issues_processed;
		report.failures += result.value.mirror_failures;
		if (result.value.kind === "failed") report.failures += 1;
		if (result.value.kind === "completed") report.backfills_completed += 1;
	} else {
		const sweep = await sweep_repo(db, provider, installation, row, project_row, now, create_cap);
		if (!sweep.ok) {
			report.failures += 1;
			return;
		}
		report.issues_upserted += sweep.value.issues_upserted;
		report.failures += sweep.value.mirror_failures;
		if (sweep.value.kind === "not_modified") report.not_modified += 1;
	}
	const flushed = await rate_sink?.flush();
	if (flushed !== undefined && !flushed.ok) report.failures += 1;
};

/** H3 — the stored mapping resolves through `tenant_project`; a stale row from a previous claimant is unmapped, never written into. */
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
	kind: "not_modified" | "completed" | "incomplete" | "failed";
	issues_upserted: number;
	mirror_failures: number;
};

const sweep_repo = async (
	db: Database,
	provider: GitHubAppProvider,
	installation: GithubInstallation,
	row: GithubRepoSync,
	project_row: Project | null,
	now: Date,
	create_cap: number,
): Promise<Result<SweepOutcome, ServiceError>> => {
	if (installation.user_id === null) return ok({ kind: "failed", issues_upserted: 0, mirror_failures: 0 });
	const iso = now.toISOString();
	const installation_id = installation.installation_id;
	const mapped = project_row !== null;
	const base_query = mapped
		? { repo: row.repo, state: "all" as const, since: row.since ?? undefined, etag: row.etag ?? undefined }
		: { repo: row.repo, state: "open" as const, etag: row.etag ?? undefined };

	let page = 1;
	let pages_run = 0;
	let issues_upserted = 0;
	let mirror_failures = 0;
	let throttled = 0;
	let open_seen = 0;
	let max_updated: string | null = null;
	let page1_etag: string | null = null;

	while (pages_run < MAX_PAGES_PER_RUN) {
		// The stored ETag validates the page-1 request only.
		const result = await provider.issues_list(String(installation_id), {
			...base_query,
			etag: page === 1 ? base_query.etag : undefined,
			page,
		});
		if (!result.ok) return ok({ kind: "failed", issues_upserted, mirror_failures });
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
				{ installation_id, user_id: installation.user_id },
				to_mirror_issue(issue, { repo_id: row.repo_id, repo: row.repo }),
				project_row,
				{ origin: "reconcile", create_cap },
			);
			if (!mirror_result.ok) {
				mirror_failures += 1;
				continue;
			}
			if (is_upserted(mirror_result.value)) issues_upserted += 1;
			if (mirror_result.value.kind === "throttled") throttled += 1;
		}

		pages_run += 1;
		if (next_page === null) {
			// AD-26 — a throttled create means issues beyond the cap were
			// counted, not mirrored: the run is INCOMPLETE, so neither `since`
			// nor the ETag advances and the next tick re-drains them.
			if (throttled > 0) return ok({ kind: "incomplete", issues_upserted, mirror_failures });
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
		page = next_page;
	}

	// Ran out of pages before the listing finished: the run did NOT complete,
	// so neither `since` nor the ETag may advance — next tick re-lists the
	// same window (mirror upserts are idempotent) and keeps draining.
	return ok({ kind: "incomplete", issues_upserted, mirror_failures });
};

/** The outcomes that count as a mirror write for the report. */
const is_upserted = (outcome: MirrorUpsertOutcome): boolean =>
	outcome.kind === "created" ||
	outcome.kind === "updated" ||
	outcome.kind === "reattached" ||
	outcome.kind === "superseded_created";

// ---------------------------------------------------------------------------
// single-repo entry (the `POST /github/repos/:repo_id/sync` seam, task 1.5)
// ---------------------------------------------------------------------------

export const reconcile_single_repo = async (
	db: Database,
	provider: GitHubAppProvider,
	repo_id: number,
	now: Date,
	rate_sink?: RateRecorder,
	opts?: { create_cap?: number },
): Promise<Result<ReconcileReport, ServiceError>> => {
	const report: ReconcileReport = {
		repos_reconciled: 0,
		issues_upserted: 0,
		not_modified: 0,
		backfills_completed: 0,
		failures: 0,
		skipped_installations: 0,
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

	if (row.removed_at !== null) {
		await db.update(github_repo_sync).set({ removed_at: null }).where(eq(github_repo_sync.repo_id, repo_id));
		row.removed_at = null;
	}

	await run_one_repo(
		db,
		provider,
		installation,
		row,
		now,
		rate_sink,
		report,
		opts?.create_cap ?? MIRROR_CREATE_CAP_DEFAULT,
	);
	const flushed = await rate_sink?.flush();
	if (flushed !== undefined && !flushed.ok) report.failures += 1;
	return ok(report);
};
