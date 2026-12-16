/**
 * @module tests/e2e/fixtures/github-issues
 *
 * Typed seed fixture for the devpad-inbox GitHub-mirror surfaces (plan task
 * 5.7, D1–D8 census states + `inbox-ui.spec.ts`). Mirrors `outline.ts`'s
 * structure — drizzle-schema inserts, delete-then-insert idempotency, fixed
 * ids in `github-issues-ids.ts`.
 *
 * Everything is owned by the E2E user and lives in TWO DEDICATED projects
 * (`e2e-inbox-mirror`, `e2e-inbox-consumer`) so no existing page or fixture's
 * data changes. Shape:
 *
 *   installation 921101 (User f0rbit, selected, CLAIMED by the E2E user)
 *     └─ github_repo_sync
 *          ├─ f0rbit/ui         → e2e-inbox-mirror (mapped, reconciled 4m ago, 12 open)
 *          ├─ f0rbit/groundwork  (unmapped, 4 open)  ── D8
 *          ├─ f0rbit/hackertui   (unmapped, 2 open)  ── D8
 *          └─ f0rbit/forbit-astro → e2e-inbox-sync-pending (mapped, never reconciled)
 *   installation 921102 (Organization f0rbit-labs, all, claimed, SUSPENDED) ── D7
 *
 *   e2e-inbox-mirror (project A, repo f0rbit/ui)
 *     ├─ mirror-open     (#23 open, LOCKED, 3 comments, labels, devpad[bot] footer) D1/D2/D3/D6
 *     ├─ mirror-done     (#19 closed completed, task COMPLETED)                    D3
 *     ├─ mirror-released (#21 closed, complete_on "released", NOT completed)       D3
 *     ├─ mirror-detached (#12 closed, detached_at set, task UNLOCKED)              D2
 *     ├─ mirror-stale    (#17 open, blocks consumer-stale, link 20d old)           D4 warning
 *     ├─ mirror-fresh    (#15 open, blocks consumer-fresh, fresh link)             D4 info
 *     ├─ mirror-released-blocker (#26 closed released, blocks consumer-released)   D4 awaiting release
 *     └─ human task      (kind:"human", instructions, blocks a local task)         D5
 *
 *   e2e-inbox-consumer (project B, no repo)
 *     ├─ consumer-stale   (blocked by mirror-stale)
 *     ├─ consumer-fresh   (blocked by mirror-fresh)
 *     └─ consumer-released (blocked by mirror-released-blocker)
 *
 *   e2e-inbox-sync-pending (project C, repo f0rbit/forbit-astro) — settings
 *     "first sync pending". e2e-inbox-unlisted (project D, repo_url points at
 *     the uninstalled f0rbit/ghost-repo) — settings "not in your github app".
 *
 * Timestamps are WINDOW-RELATIVE (computed at seed time), never fixed dates —
 * the D4 staleness basis is the blocks link's `created_at` (AD-19) and 20 days
 * must stay past the 14-day warning threshold on every run.
 *
 * All inserts are single-row (well under the D1 100-param limit), so no
 * `rows_per_insert` batching is needed; FKs are ON on the D1 seed path and the
 * delete/insert order respects them.
 */

import {
	github_installation,
	github_repo_sync,
	project,
	session,
	task,
	task_issue,
	task_link,
	user,
} from "@devpad/schema/database/schema";
import type { Database as DrizzleDatabase } from "@devpad/schema/database/types";
import { eq, inArray } from "drizzle-orm";
import {
	E2E_INBOX_CONSUMER_PROJECT_ID,
	E2E_INBOX_PENDING_PROJECT_ID,
	E2E_INBOX_UNLISTED_PROJECT_ID,
	E2E_INSTALLATION_ORG_ID,
	E2E_INSTALLATION_USER_ID,
	E2E_LINK_FRESH_ID,
	E2E_LINK_HUMAN_ID,
	E2E_LINK_RELEASED_ID,
	E2E_LINK_STALE_ID,
	E2E_REPO_FORBIT_ASTRO,
	E2E_REPO_FORBIT_ASTRO_ID,
	E2E_REPO_GROUNDWORK,
	E2E_REPO_GROUNDWORK_ID,
	E2E_REPO_HACKERTUI,
	E2E_REPO_HACKERTUI_ID,
	E2E_REPO_UI,
	E2E_REPO_UI_ID,
	E2E_SESSION_NO_INSTALLATIONS,
	E2E_TASK_CONSUMER_FRESH,
	E2E_TASK_CONSUMER_RELEASED,
	E2E_TASK_CONSUMER_STALE,
	E2E_TASK_HUMAN,
	E2E_TASK_HUMAN_BLOCKS,
	E2E_TASK_HUMAN_BLOCKS_TITLE,
	E2E_TASK_HUMAN_INSTRUCTIONS,
	E2E_TASK_HUMAN_TITLE,
	E2E_TASK_MIRROR_DETACHED,
	E2E_TASK_MIRROR_DONE,
	E2E_TASK_MIRROR_FRESH,
	E2E_TASK_MIRROR_OPEN,
	E2E_TASK_MIRROR_OPEN_FOOTER,
	E2E_TASK_MIRROR_RELEASED,
	E2E_TASK_MIRROR_RELEASED_BLOCKER,
	E2E_TASK_MIRROR_STALE,
	E2E_USER_NO_INSTALLATIONS,
	E2E_USER_ID,
	E2E_INBOX_MIRROR_PROJECT_ID,
} from "./github-issues-ids";

export {
	E2E_INBOX_CONSUMER_PROJECT_ID,
	E2E_INBOX_MIRROR_PROJECT_ID,
	E2E_INSTALLATION_ORG_ID,
	E2E_INSTALLATION_USER_ID,
	E2E_LINK_FRESH_ID,
	E2E_LINK_HUMAN_ID,
	E2E_LINK_RELEASED_ID,
	E2E_LINK_STALE_ID,
	E2E_REPO_GROUNDWORK,
	E2E_REPO_GROUNDWORK_ID,
	E2E_REPO_HACKERTUI,
	E2E_REPO_HACKERTUI_ID,
	E2E_REPO_UI,
	E2E_REPO_UI_ID,
	E2E_SESSION_NO_INSTALLATIONS,
	E2E_TASK_CONSUMER_FRESH,
	E2E_TASK_CONSUMER_FRESH_TITLE,
	E2E_TASK_CONSUMER_RELEASED,
	E2E_TASK_CONSUMER_RELEASED_TITLE,
	E2E_TASK_CONSUMER_STALE,
	E2E_TASK_CONSUMER_STALE_TITLE,
	E2E_TASK_HUMAN,
	E2E_TASK_HUMAN_BLOCKS,
	E2E_TASK_HUMAN_BLOCKS_TITLE,
	E2E_TASK_HUMAN_INSTRUCTIONS,
	E2E_TASK_HUMAN_TITLE,
	E2E_TASK_MIRROR_DETACHED,
	E2E_TASK_MIRROR_DETACHED_NUMBER,
	E2E_TASK_MIRROR_DONE,
	E2E_TASK_MIRROR_DONE_NUMBER,
	E2E_TASK_MIRROR_FRESH,
	E2E_TASK_MIRROR_FRESH_NUMBER,
	E2E_TASK_MIRROR_OPEN,
	E2E_TASK_MIRROR_OPEN_FOOTER,
	E2E_TASK_MIRROR_OPEN_NUMBER,
	E2E_TASK_MIRROR_OPEN_TITLE,
	E2E_TASK_MIRROR_RELEASED,
	E2E_TASK_MIRROR_RELEASED_NUMBER,
	E2E_TASK_MIRROR_STALE,
	E2E_TASK_MIRROR_STALE_NUMBER,
	E2E_USER_NO_INSTALLATIONS,
	E2E_USER_ID,
} from "./github-issues-ids";

const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

const SEED_AT = Date.now();
const SEED_NOW = new Date(SEED_AT).toISOString();
const days_ago = (days: number): string => new Date(SEED_AT - days * DAY_MS).toISOString();
const minutes_ago = (minutes: number): string => new Date(SEED_AT - minutes * MINUTE_MS).toISOString();
/** Far-future session expiry (unix seconds, fixed): 2099-01-01T00:00:00Z. */
const SESSION_EXPIRES_AT = 4_070_908_800;

const MIRROR_TASK_IDS = [
	E2E_TASK_MIRROR_OPEN,
	E2E_TASK_MIRROR_DONE,
	E2E_TASK_MIRROR_RELEASED,
	E2E_TASK_MIRROR_DETACHED,
	E2E_TASK_MIRROR_STALE,
	E2E_TASK_MIRROR_FRESH,
	E2E_TASK_MIRROR_RELEASED_BLOCKER,
] as const;

export async function seed_github_issue_fixtures(db: DrizzleDatabase): Promise<void> {
	await delete_github_issue_fixtures(db);

	// The E2E user/session already exist (pipelines fixture owns them) —
	// never delete, never fight another fixture for the rows.
	await db
		.insert(user)
		.values({
			id: E2E_USER_NO_INSTALLATIONS,
			name: "E2E No Installations",
			email: `${E2E_USER_NO_INSTALLATIONS}@test.example`,
			email_verified: SEED_NOW,
			image_url: "https://example.com/no-installations.png",
			task_view: "list",
			github_id: 900_000_003,
			created_at: SEED_NOW,
			updated_at: SEED_NOW,
		} as never)
		.onConflictDoNothing();

	await db
		.insert(session)
		.values({
			id: E2E_SESSION_NO_INSTALLATIONS,
			userId: E2E_USER_NO_INSTALLATIONS,
			expiresAt: SESSION_EXPIRES_AT,
			access_token: null,
		} as never)
		.onConflictDoNothing();

	// ── Installations (D7) ────────────────────────────────────────────────
	await db.insert(github_installation).values({
		installation_id: E2E_INSTALLATION_USER_ID,
		user_id: E2E_USER_ID,
		account_id: 900_000_002, // the E2E user's own GitHub account
		account_login: "f0rbit",
		account_type: "User",
		repository_selection: "selected",
		permissions: { issues: "write", metadata: "read" },
		suspended_at: null,
		claimed_at: days_ago(30),
		deleted_at: null,
		rate_remaining: 4500,
		rate_limit: 5000,
		rate_reset_at: new Date(SEED_AT + 30 * MINUTE_MS).toISOString(),
		created_at: days_ago(30),
		updated_at: SEED_NOW,
	} as never);

	await db.insert(github_installation).values({
		installation_id: E2E_INSTALLATION_ORG_ID,
		user_id: E2E_USER_ID,
		account_id: 900_000_004,
		account_login: "f0rbit-labs",
		account_type: "Organization",
		repository_selection: "all",
		permissions: { issues: "write", metadata: "read", members: "read" },
		suspended_at: days_ago(5),
		claimed_at: days_ago(60),
		deleted_at: null,
		rate_remaining: null,
		rate_limit: null,
		rate_reset_at: null,
		created_at: days_ago(60),
		updated_at: SEED_NOW,
	} as never);

	// ── Projects (dedicated) ──────────────────────────────────────────────
	await db.insert(project).values({
		id: E2E_INBOX_MIRROR_PROJECT_ID,
		owner_id: E2E_USER_ID,
		name: E2E_INBOX_MIRROR_PROJECT_ID,
		project_id: E2E_INBOX_MIRROR_PROJECT_ID,
		description: "E2E fixture: project mapped to f0rbit/ui with GitHub-mirrored tasks.",
		repo_url: `https://github.com/${E2E_REPO_UI}`,
		repo_id: E2E_REPO_UI_ID,
		visibility: "PRIVATE",
		status: "DEVELOPMENT",
		created_at: days_ago(30),
		updated_at: SEED_NOW,
		created_by: "user",
		modified_by: "user",
		protected: false,
		deleted: false,
	} as never);

	await db.insert(project).values({
		id: E2E_INBOX_CONSUMER_PROJECT_ID,
		owner_id: E2E_USER_ID,
		name: E2E_INBOX_CONSUMER_PROJECT_ID,
		project_id: E2E_INBOX_CONSUMER_PROJECT_ID,
		description: "E2E fixture: consumer project holding tasks blocked by project A's upstream mirrors.",
		repo_url: null,
		repo_id: null,
		visibility: "PRIVATE",
		status: "DEVELOPMENT",
		created_at: days_ago(30),
		updated_at: SEED_NOW,
		created_by: "user",
		modified_by: "user",
		protected: false,
		deleted: false,
	} as never);

	// ── Settings-picker projects (census `repo-sync-pending` / `repo-not-in-app`) ─
	await db.insert(project).values({
		id: E2E_INBOX_PENDING_PROJECT_ID,
		owner_id: E2E_USER_ID,
		name: E2E_INBOX_PENDING_PROJECT_ID,
		project_id: E2E_INBOX_PENDING_PROJECT_ID,
		description: "E2E fixture: mapped to a repo that has never been reconciled.",
		repo_url: `https://github.com/${E2E_REPO_FORBIT_ASTRO}`,
		repo_id: E2E_REPO_FORBIT_ASTRO_ID,
		visibility: "PRIVATE",
		status: "DEVELOPMENT",
		created_at: days_ago(30),
		updated_at: SEED_NOW,
		created_by: "user",
		modified_by: "user",
		protected: false,
		deleted: false,
	} as never);

	await db.insert(project).values({
		id: E2E_INBOX_UNLISTED_PROJECT_ID,
		owner_id: E2E_USER_ID,
		name: E2E_INBOX_UNLISTED_PROJECT_ID,
		project_id: E2E_INBOX_UNLISTED_PROJECT_ID,
		description: "E2E fixture: repo_url names a repo outside every github app installation.",
		repo_url: `https://github.com/f0rbit/ghost-repo`,
		repo_id: null,
		visibility: "PRIVATE",
		status: "DEVELOPMENT",
		created_at: days_ago(30),
		updated_at: SEED_NOW,
		created_by: "user",
		modified_by: "user",
		protected: false,
		deleted: false,
	} as never);

	// ── Mirrored tasks (created_by "github" — the mirror owns their fields) ─
	const base_task = {
		owner_id: E2E_USER_ID,
		project_id: E2E_INBOX_MIRROR_PROJECT_ID,
		visibility: "PRIVATE" as const,
		created_at: days_ago(21),
		updated_at: SEED_NOW,
		created_by: "github" as const,
		modified_by: "github" as const,
		protected: false,
		deleted: false,
		rev: 0,
		priority: "MEDIUM" as const,
		parent_id: null,
	};

	await db.insert(task).values({
		...base_task,
		id: E2E_TASK_MIRROR_OPEN,
		title: "Canvas nodes drop edge chips when zooming",
		description: `Steps reported by the machine agent.\n\n1. open the project canvas\n2. zoom from map to node level\n3. the chips disappear\n\n${E2E_TASK_MIRROR_OPEN_FOOTER}`,
		kind: "task",
		completion_policy: "manual",
		progress: "IN_PROGRESS",
		rank: "i0",
	} as never);

	await db.insert(task).values({
		...base_task,
		id: E2E_TASK_MIRROR_DONE,
		title: "Adopt the batched rollup reader",
		kind: "task",
		completion_policy: "manual",
		progress: "COMPLETED",
		completed_via: "github",
		rank: "i1",
	} as never);

	await db.insert(task).values({
		...base_task,
		id: E2E_TASK_MIRROR_RELEASED,
		title: "Publish the inbox digest to the daemon",
		kind: "task",
		completion_policy: "manual",
		progress: "UNSTARTED",
		rank: "i2",
	} as never);

	await db.insert(task).values({
		...base_task,
		id: E2E_TASK_MIRROR_DETACHED,
		title: "Detached mirror keeps its issue link",
		kind: "task",
		completion_policy: "manual",
		progress: "IN_PROGRESS",
		rank: "i3",
	} as never);

	await db.insert(task).values({
		...base_task,
		id: E2E_TASK_MIRROR_STALE,
		title: "Upstream rank keys diverge from devpad",
		kind: "task",
		completion_policy: "manual",
		progress: "UNSTARTED",
		rank: "i4",
	} as never);

	await db.insert(task).values({
		...base_task,
		id: E2E_TASK_MIRROR_FRESH,
		title: "Upstream tree helper landed",
		kind: "task",
		completion_policy: "manual",
		progress: "UNSTARTED",
		rank: "i5",
	} as never);

	await db.insert(task).values({
		...base_task,
		id: E2E_TASK_MIRROR_RELEASED_BLOCKER,
		title: "Publish the shared rank helper to npm",
		kind: "task",
		completion_policy: "manual",
		progress: "UNSTARTED",
		rank: "i8",
	} as never);

	// ── Local tasks: the human blocker's target (project A) + the two project B consumers ─
	const local_task = { ...base_task, created_by: "user" as const, modified_by: "user" as const };

	await db.insert(task).values({
		...local_task,
		id: E2E_TASK_HUMAN_BLOCKS,
		title: E2E_TASK_HUMAN_BLOCKS_TITLE,
		kind: "task",
		completion_policy: "manual",
		progress: "UNSTARTED",
		rank: "i6",
	} as never);

	await db.insert(task).values({
		...local_task,
		id: E2E_TASK_HUMAN,
		title: E2E_TASK_HUMAN_TITLE,
		description: E2E_TASK_HUMAN_INSTRUCTIONS,
		kind: "human",
		completion_policy: "manual",
		progress: "IN_PROGRESS",
		rank: "i7",
	} as never);

	const consumer_task = { ...local_task, project_id: E2E_INBOX_CONSUMER_PROJECT_ID };

	await db.insert(task).values({
		...consumer_task,
		id: E2E_TASK_CONSUMER_STALE,
		title: "Sync the canvas layout with upstream",
		kind: "task",
		completion_policy: "manual",
		progress: "UNSTARTED",
		rank: "i0",
	} as never);

	await db.insert(task).values({
		...consumer_task,
		id: E2E_TASK_CONSUMER_FRESH,
		title: "Adopt the shared rank helper",
		kind: "task",
		completion_policy: "manual",
		progress: "UNSTARTED",
		rank: "i1",
	} as never);

	await db.insert(task).values({
		...consumer_task,
		id: E2E_TASK_CONSUMER_RELEASED,
		title: "Ship the shared rank helper",
		kind: "task",
		completion_policy: "manual",
		progress: "UNSTARTED",
		rank: "i2",
	} as never);

	// ── Mirror bindings (task_issue; issue numbers unique per repo) ────────
	const base_issue = {
		installation_id: E2E_INSTALLATION_USER_ID,
		repo_id: E2E_REPO_UI_ID,
		repo: E2E_REPO_UI,
		synced_at: SEED_NOW,
	};

	await db.insert(task_issue).values({
		task_id: E2E_TASK_MIRROR_OPEN,
		...base_issue,
		number: 23,
		url: `https://github.com/${E2E_REPO_UI}/issues/23`,
		node_id: "node_e2e-inbox-mirror-open",
		state: "open",
		state_reason: null,
		labels: ["bug", "help wanted"],
		author_login: "devpad[bot]",
		author_association: "NONE",
		comments: 3,
		gh_updated_at: minutes_ago(120),
		detached_at: null,
		complete_on: "closed",
		closed_at: null,
	} as never);

	await db.insert(task_issue).values({
		task_id: E2E_TASK_MIRROR_DONE,
		...base_issue,
		number: 19,
		url: `https://github.com/${E2E_REPO_UI}/issues/19`,
		node_id: "node_e2e-inbox-mirror-done",
		state: "closed",
		state_reason: "completed",
		labels: ["bug"],
		author_login: "octocat",
		author_association: "NONE",
		comments: 1,
		gh_updated_at: days_ago(3),
		detached_at: null,
		complete_on: "closed",
		closed_at: days_ago(3),
	} as never);

	await db.insert(task_issue).values({
		task_id: E2E_TASK_MIRROR_RELEASED,
		...base_issue,
		number: 21,
		url: `https://github.com/${E2E_REPO_UI}/issues/21`,
		node_id: "node_e2e-inbox-mirror-released",
		state: "closed",
		state_reason: "completed",
		labels: ["feature"],
		author_login: "octocat",
		author_association: "NONE",
		comments: 0,
		gh_updated_at: days_ago(2),
		detached_at: null,
		complete_on: "released",
		closed_at: days_ago(2),
	} as never);

	await db.insert(task_issue).values({
		task_id: E2E_TASK_MIRROR_DETACHED,
		...base_issue,
		number: 12,
		url: `https://github.com/${E2E_REPO_UI}/issues/12`,
		node_id: "node_e2e-inbox-mirror-detached",
		state: "closed",
		state_reason: "not_planned",
		labels: [],
		author_login: "octocat",
		author_association: "NONE",
		comments: 2,
		gh_updated_at: days_ago(4),
		detached_at: days_ago(1),
		complete_on: "closed",
		closed_at: days_ago(4),
	} as never);

	await db.insert(task_issue).values({
		task_id: E2E_TASK_MIRROR_STALE,
		...base_issue,
		number: 17,
		url: `https://github.com/${E2E_REPO_UI}/issues/17`,
		node_id: "node_e2e-inbox-mirror-stale",
		state: "open",
		state_reason: null,
		labels: ["upstream"],
		author_login: "octocat",
		author_association: "NONE",
		comments: 1,
		gh_updated_at: days_ago(20),
		detached_at: null,
		complete_on: "closed",
		closed_at: null,
	} as never);

	await db.insert(task_issue).values({
		task_id: E2E_TASK_MIRROR_FRESH,
		...base_issue,
		number: 15,
		url: `https://github.com/${E2E_REPO_UI}/issues/15`,
		node_id: "node_e2e-inbox-mirror-fresh",
		state: "open",
		state_reason: null,
		labels: [],
		author_login: "octocat",
		author_association: "NONE",
		comments: 0,
		gh_updated_at: SEED_NOW,
		detached_at: null,
		complete_on: "closed",
		closed_at: null,
	} as never);

	await db.insert(task_issue).values({
		task_id: E2E_TASK_MIRROR_RELEASED_BLOCKER,
		...base_issue,
		number: 26,
		url: `https://github.com/${E2E_REPO_UI}/issues/26`,
		node_id: "node_e2e-inbox-mirror-released-blocker",
		state: "closed",
		state_reason: "completed",
		labels: ["release"],
		author_login: "octocat",
		author_association: "NONE",
		comments: 0,
		gh_updated_at: days_ago(2),
		detached_at: null,
		complete_on: "released",
		closed_at: days_ago(2),
	} as never);

	// ── Repo sync state (D8) ──────────────────────────────────────────────
	await db.insert(github_repo_sync).values({
		repo_id: E2E_REPO_UI_ID,
		installation_id: E2E_INSTALLATION_USER_ID,
		repo: E2E_REPO_UI,
		project_id: E2E_INBOX_MIRROR_PROJECT_ID,
		etag: 'W/"e2e-inbox-ui"',
		since: days_ago(1),
		backfilled_at: days_ago(1),
		backfill_page: null,
		last_reconciled_at: minutes_ago(4),
		removed_at: null,
		open_count: 12,
		created_at: days_ago(30),
	} as never);

	await db.insert(github_repo_sync).values({
		repo_id: E2E_REPO_GROUNDWORK_ID,
		installation_id: E2E_INSTALLATION_USER_ID,
		repo: E2E_REPO_GROUNDWORK,
		project_id: null,
		etag: null,
		since: null,
		backfilled_at: null,
		backfill_page: null,
		last_reconciled_at: null,
		removed_at: null,
		open_count: 4,
		created_at: days_ago(30),
	} as never);

	await db.insert(github_repo_sync).values({
		repo_id: E2E_REPO_HACKERTUI_ID,
		installation_id: E2E_INSTALLATION_USER_ID,
		repo: E2E_REPO_HACKERTUI,
		project_id: null,
		etag: null,
		since: null,
		backfilled_at: null,
		backfill_page: null,
		last_reconciled_at: null,
		removed_at: null,
		open_count: 2,
		created_at: days_ago(30),
	} as never);

	// The "first sync pending" repo: linked but never reconciled.
	await db.insert(github_repo_sync).values({
		repo_id: E2E_REPO_FORBIT_ASTRO_ID,
		installation_id: E2E_INSTALLATION_USER_ID,
		repo: E2E_REPO_FORBIT_ASTRO,
		project_id: E2E_INBOX_PENDING_PROJECT_ID,
		etag: null,
		since: null,
		backfilled_at: null,
		backfill_page: null,
		last_reconciled_at: null,
		removed_at: null,
		open_count: 6,
		created_at: days_ago(30),
	} as never);

	// ── Blocks links (`created_at` is D4's staleness basis) ───────────────
	await db.insert(task_link).values({
		id: E2E_LINK_STALE_ID,
		src_id: E2E_TASK_MIRROR_STALE,
		dst_id: E2E_TASK_CONSUMER_STALE,
		kind: "blocks",
		ref: null,
		note: null,
		created_at: days_ago(20),
		updated_at: days_ago(20),
		created_by: "user",
		modified_by: "user",
		protected: false,
		deleted: false,
	} as never);

	await db.insert(task_link).values({
		id: E2E_LINK_FRESH_ID,
		src_id: E2E_TASK_MIRROR_FRESH,
		dst_id: E2E_TASK_CONSUMER_FRESH,
		kind: "blocks",
		ref: null,
		note: null,
		created_at: SEED_NOW,
		updated_at: SEED_NOW,
		created_by: "user",
		modified_by: "user",
		protected: false,
		deleted: false,
	} as never);

	await db.insert(task_link).values({
		id: E2E_LINK_RELEASED_ID,
		src_id: E2E_TASK_MIRROR_RELEASED_BLOCKER,
		dst_id: E2E_TASK_CONSUMER_RELEASED,
		kind: "blocks",
		ref: null,
		note: null,
		created_at: days_ago(3),
		updated_at: days_ago(3),
		created_by: "user",
		modified_by: "user",
		protected: false,
		deleted: false,
	} as never);

	await db.insert(task_link).values({
		id: E2E_LINK_HUMAN_ID,
		src_id: E2E_TASK_HUMAN,
		dst_id: E2E_TASK_HUMAN_BLOCKS,
		kind: "blocks",
		ref: null,
		note: null,
		created_at: days_ago(2),
		updated_at: days_ago(2),
		created_by: "user",
		modified_by: "user",
		protected: false,
		deleted: false,
	} as never);
}

async function delete_github_issue_fixtures(db: DrizzleDatabase): Promise<void> {
	await db.delete(task_issue).where(inArray(task_issue.task_id, [...MIRROR_TASK_IDS]));
	await db
		.delete(github_repo_sync)
		.where(inArray(github_repo_sync.installation_id, [E2E_INSTALLATION_USER_ID, E2E_INSTALLATION_ORG_ID]));
	await db
		.delete(task_link)
		.where(inArray(task_link.id, [E2E_LINK_STALE_ID, E2E_LINK_FRESH_ID, E2E_LINK_RELEASED_ID, E2E_LINK_HUMAN_ID]));
	await db
		.delete(task)
		.where(
			inArray(task.id, [
				...MIRROR_TASK_IDS,
				E2E_TASK_HUMAN,
				E2E_TASK_HUMAN_BLOCKS,
				E2E_TASK_CONSUMER_STALE,
				E2E_TASK_CONSUMER_FRESH,
				E2E_TASK_CONSUMER_RELEASED,
			]),
		);
	await db.delete(project).where(eq(project.id, E2E_INBOX_MIRROR_PROJECT_ID));
	await db.delete(project).where(eq(project.id, E2E_INBOX_CONSUMER_PROJECT_ID));
	await db.delete(project).where(eq(project.id, E2E_INBOX_PENDING_PROJECT_ID));
	await db.delete(project).where(eq(project.id, E2E_INBOX_UNLISTED_PROJECT_ID));
	await db
		.delete(github_installation)
		.where(inArray(github_installation.installation_id, [E2E_INSTALLATION_USER_ID, E2E_INSTALLATION_ORG_ID]));
	// The two users/sessions are never deleted: the E2E user is shared with
	// every other fixture, and the no-installations user is re-inserted
	// idempotently above (onConflictDoNothing).
}
