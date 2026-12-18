/**
 * Open-issue backfill (devpad-inbox task 1.6, AD-9). When a repo becomes
 * mapped and `github_repo_sync.backfilled_at` is null, this lists OPEN
 * issues only (no `since`, no ETag — it must see everything once) and
 * mirrors each through `upsert_mirror`. Bounded at `MAX_PAGES_PER_RUN`
 * pages per run; progress persists in `backfill_page` so the next tick
 * resumes exactly where it stopped, and `backfilled_at` is set only when a
 * run reaches the last page.
 */

import type { Project } from "@devpad/schema";
import { github_repo_sync } from "@devpad/schema/database/schema";
import type { Database } from "@devpad/schema/database/types";
import { ok, type Result } from "@f0rbit/corpus";
import { eq } from "drizzle-orm";
import type { ServiceError } from "../errors.js";
import type { GitHubAppProvider } from "./app-provider.js";
import { to_mirror_issue } from "./map.js";
import {
	now_iso,
	upsert_mirror,
	detach_mirrors,
	type ClaimedInstallation,
	type MirrorUpsertOutcome,
} from "./mirror.js";

export const MAX_PAGES_PER_RUN = 3;

/**
 * The mirror outcome vocabulary as runtime sets — this worktree's
 * `MirrorUpsertOutcome` predates task 6.2's widened union
 * (`reattached`/`superseded_created`), so literal comparisons against the
 * not-yet-existing kinds are compile errors until the branches integrate.
 */
const MIRROR_WRITE_KINDS: ReadonlySet<string> = new Set(["created", "updated", "reattached", "superseded_created"]);

const is_mirror_write = (kind: MirrorUpsertOutcome["kind"]): boolean => MIRROR_WRITE_KINDS.has(kind);

export type BackfillOutcome = {
	kind: "completed" | "partial" | "failed" | "removed";
	/** Mirror writes this run actually made (created or updated, not no-ops). */
	issues_processed: number;
	open_count: number | null;
	/** Per-issue mirror failures (tolerated — the page still counts as processed). */
	mirror_failures: number;
};

export const backfill_repo = async (
	db: Database,
	provider: GitHubAppProvider,
	installation: ClaimedInstallation,
	row: typeof github_repo_sync.$inferSelect,
	project: Project | null,
	now: Date,
): Promise<Result<BackfillOutcome, ServiceError>> => {
	const iso = now.toISOString();
	let page = row.backfill_page ?? 1;
	let issues_processed = 0;
	// A run starting at page 1 recounts from scratch; resumed runs accumulate.
	let open_count = page === 1 ? 0 : (row.open_count ?? 0);
	let mirror_failures = 0;

	for (let pages_run = 0; pages_run < MAX_PAGES_PER_RUN; pages_run++) {
		const result = await provider.issues_list(String(installation.installation_id), {
			repo: row.repo,
			state: "open",
			page,
		});
		if (!result.ok) {
			// A 404 means the repo is gone from this installation — mark it
			// removed (the transfer fallback) and detach its mirrors, exactly
			// like the incremental sweep does.
			if (result.error.kind === "not_found") {
				await db
					.update(github_repo_sync)
					.set({ removed_at: now_iso() })
					.where(eq(github_repo_sync.repo_id, row.repo_id));
				const detached = await detach_mirrors(db, { installation_id: row.installation_id, repo_id: row.repo_id });
				if (!detached.ok) return detached;
				return ok({
					kind: "removed",
					issues_processed,
					open_count: open_count > 0 ? open_count : null,
					mirror_failures,
				});
			}
			// The page (and every page before it) was persisted — the next tick
			// resumes at the same cursor. Mirror idempotency covers any partial
			// page that did get processed before a failure.
			return ok({ kind: "failed", issues_processed, open_count: open_count > 0 ? open_count : null, mirror_failures });
		}
		// No ETag is ever sent on backfill, so a 304 cannot happen; treat it as
		// "nothing more to do" rather than stalling the cursor.
		const list = result.value;
		if ("not_modified" in list) break;

		const { issues, next_page } = list;
		const real_issues = issues.filter((issue) => !issue.is_pull_request);
		open_count += real_issues.length;

		for (const issue of real_issues) {
			if (project === null) continue;
			const mirror_result: Awaited<ReturnType<typeof upsert_mirror>> = await upsert_mirror(
				db,
				installation,
				to_mirror_issue(issue, { repo_id: row.repo_id, repo: row.repo }),
				project,
				// AD-26 — the backfill is EXEMPT from the per-repo create cap
				// (user-initiated and page-bounded).
				{ origin: "backfill", create_cap: Number.MAX_SAFE_INTEGER },
			);
			if (!mirror_result.ok) {
				mirror_failures += 1;
				continue;
			}
			const outcome = mirror_result.value;
			if (is_mirror_write(outcome.kind)) issues_processed += 1;
		}
		const finished = next_page === null;
		await db
			.update(github_repo_sync)
			.set({
				backfill_page: finished ? null : next_page,
				backfilled_at: finished ? iso : undefined,
				// the incremental sweep starts from the completion moment, so its
				// first listing is the small "everything since backfill" window
				...(finished ? { since: iso } : {}),
				open_count,
				last_reconciled_at: iso,
			})
			.where(eq(github_repo_sync.repo_id, row.repo_id));

		if (finished) return ok({ kind: "completed", issues_processed, open_count, mirror_failures });
		page = next_page;
	}

	return ok({ kind: "partial", issues_processed, open_count: open_count > 0 ? open_count : null, mirror_failures });
};
