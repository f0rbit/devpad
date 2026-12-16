/**
 * @module tests/e2e/fixtures/github-issues-ids
 *
 * Fixed fixture ids for the devpad-inbox GitHub-mirror e2e/census surfaces
 * (plan task 5.7), in a module with NO runtime imports — same node-safe
 * re-export split as `outline-ids.ts`.
 *
 * Id-range allocation: integration suites own 71xx–74xx/920001–5
 * (`github-mirror`), 75xx/76xx (releases + install-claim), 78xx
 * (`file-upstream`), 79xx (`inbox`), 800000+ (`reconcile`), and
 * 925xxx–928xxx (the other mirror-area suites). This fixture claims
 * 7701–7703 (repo ids) and 921101/921102 (installation ids) so no shared
 * database ever sees a collision.
 */

export { E2E_SESSION_ID, E2E_USER_ID } from "./pipeline-ids";

// ─── Projects (dedicated, so existing pages and fixtures are unchanged) ────

/** Project A — mapped to f0rbit/ui; holds every mirrored task + the human task. */
export const E2E_INBOX_MIRROR_PROJECT_ID = "e2e-inbox-mirror" as const;
/** Project B — the consumer; holds the tasks the A mirrors block. No repo. */
export const E2E_INBOX_CONSUMER_PROJECT_ID = "e2e-inbox-consumer" as const;

// ─── Installations ──────────────────────────────────────────────────────────

/**
 * Claimed User installation for the E2E user's `github_id` (900_000_002):
 * D7's connected/selected row, and the tenant every mirror below reads
 * through. `account_id` MUST equal the seeded user's `github_id`.
 */
export const E2E_INSTALLATION_USER_ID = 921101 as const;
/** Organization installation, claimed then suspended — D7's suspended row. */
export const E2E_INSTALLATION_ORG_ID = 921102 as const;

// ─── Repos (github_repo_sync) ───────────────────────────────────────────────

/** Mapped repo (project A) — reconciled 4 minutes ago, open_count 12. */
export const E2E_REPO_UI_ID = 7701 as const;
export const E2E_REPO_UI = "f0rbit/ui" as const;
/** Unmapped repo — D8's digest/repo-list rows (open_count 4). */
export const E2E_REPO_GROUNDWORK_ID = 7702 as const;
export const E2E_REPO_GROUNDWORK = "f0rbit/groundwork" as const;
/** Unmapped repo — D8 (open_count 2). */
export const E2E_REPO_HACKERTUI_ID = 7703 as const;
export const E2E_REPO_HACKERTUI = "f0rbit/hackertui" as const;
/**
 * Mapped repo of the "first sync pending" project (census `repo-sync-pending`):
 * in the app and linked, but never reconciled (`last_reconciled_at` null).
 */
export const E2E_REPO_FORBIT_ASTRO_ID = 7704 as const;
export const E2E_REPO_FORBIT_ASTRO = "f0rbit/forbit-astro" as const;

// ─── Mirrored tasks (project A, created_by "github", task_issue bound) ──────

/**
 * Open mirror with a lock, comments and labels, filed by the App bot
 * (author_login `devpad[bot]` → trusted under a configured App) with the
 * App-authored footer as the body's last line. Drives D1 (issue chip),
 * D2 (locked title/description), D3 (locked "done" segment) and D6
 * (provenance glyph).
 */
export const E2E_TASK_MIRROR_OPEN = "task_e2e-inbox-mirror-open" as const;
/** Open issue #23's number/title (the issue chip + editor copy read these). */
export const E2E_TASK_MIRROR_OPEN_NUMBER = 23 as const;
export const E2E_TASK_MIRROR_OPEN_TITLE = "Canvas nodes drop edge chips when zooming" as const;
/** The App-authored footer line the bot body ends with (demo copy). */
export const E2E_TASK_MIRROR_OPEN_FOOTER =
	"Filed from chamber · devpad task task_e2e-inbox-mirror-open · opencode" as const;

/** Closed + completed mirror (issue #19, complete_on "closed") — D3's done copy. */
export const E2E_TASK_MIRROR_DONE = "task_e2e-inbox-mirror-done" as const;
export const E2E_TASK_MIRROR_DONE_NUMBER = 19 as const;

/**
 * Closed mirror in `complete_on: "released"` mode whose task is still
 * UNSTARTED — no release has been published, so it never completes.
 * D3's released copy ("waiting for a release").
 */
export const E2E_TASK_MIRROR_RELEASED = "task_e2e-inbox-mirror-released" as const;
export const E2E_TASK_MIRROR_RELEASED_NUMBER = 21 as const;

/** Detached mirror (issue #12, `detached_at` set) — D2's neutral detached note. */
export const E2E_TASK_MIRROR_DETACHED = "task_e2e-inbox-mirror-detached" as const;
export const E2E_TASK_MIRROR_DETACHED_NUMBER = 12 as const;

/** Open mirror whose blocks link into project B is 20 days old — D4's warning tone. */
export const E2E_TASK_MIRROR_STALE = "task_e2e-inbox-mirror-stale" as const;
export const E2E_TASK_MIRROR_STALE_NUMBER = 17 as const;
/** Open mirror whose blocks link into project B is fresh — D4's info tone. */
export const E2E_TASK_MIRROR_FRESH = "task_e2e-inbox-mirror-fresh" as const;
export const E2E_TASK_MIRROR_FRESH_NUMBER = 15 as const;
/**
 * Closed mirror in `complete_on: "released"` mode that blocks a project B
 * consumer — the census upstream chip's "awaiting release" variant (D4).
 */
export const E2E_TASK_MIRROR_RELEASED_BLOCKER = "task_e2e-inbox-mirror-released-blocker" as const;
export const E2E_TASK_MIRROR_RELEASED_BLOCKER_NUMBER = 26 as const;

/** Age of the stale blocks link (window-relative at seed time) — past the 14-day warning threshold. */
export const E2E_INBOX_STALE_LINK_DAYS = 20 as const;

// ─── Local tasks ────────────────────────────────────────────────────────────

/** kind:"human" needs-you task (D5) — instructions in `description`. */
export const E2E_TASK_HUMAN = "task_e2e-inbox-human" as const;
export const E2E_TASK_HUMAN_TITLE = "provision VAULT_GITHUB_DISPATCH_TOKEN in vault's secrets store" as const;
export const E2E_TASK_HUMAN_INSTRUCTIONS =
	"create a fine-grained PAT with actions:write on f0rbit/chamber, add it to default_secrets_store as VAULT_GITHUB_DISPATCH_TOKEN, then mark this done. agents can't: it needs your github session." as const;
/** The local task the human task holds up — the needs-you card's "blocks" line. */
export const E2E_TASK_HUMAN_BLOCKS = "task_e2e-inbox-human-blocks" as const;
export const E2E_TASK_HUMAN_BLOCKS_TITLE = "dispatch production deploy via vault" as const;

/** Project B task blocked by E2E_TASK_MIRROR_STALE (20-day-old link) — D4 warning. */
export const E2E_TASK_CONSUMER_STALE = "task_e2e-inbox-consumer-stale" as const;
export const E2E_TASK_CONSUMER_STALE_TITLE = "Sync the canvas layout with upstream" as const;
/** Project B task blocked by E2E_TASK_MIRROR_FRESH (fresh link) — D4 info. */
export const E2E_TASK_CONSUMER_FRESH = "task_e2e-inbox-consumer-fresh" as const;
export const E2E_TASK_CONSUMER_FRESH_TITLE = "Adopt the shared rank helper" as const;
/** Project B task blocked by E2E_TASK_MIRROR_RELEASED_BLOCKER — D4 awaiting-release chip. */
export const E2E_TASK_CONSUMER_RELEASED = "task_e2e-inbox-consumer-released" as const;
export const E2E_TASK_CONSUMER_RELEASED_TITLE = "Ship the shared rank helper" as const;

// ─── Blocks links (task_link; `created_at` is D4's staleness basis) ─────────

export const E2E_LINK_STALE_ID = `link_${E2E_TASK_MIRROR_STALE}-blocks-${E2E_TASK_CONSUMER_STALE}` as const;
export const E2E_LINK_FRESH_ID = `link_${E2E_TASK_MIRROR_FRESH}-blocks-${E2E_TASK_CONSUMER_FRESH}` as const;
export const E2E_LINK_HUMAN_ID = `link_${E2E_TASK_HUMAN}-blocks-${E2E_TASK_HUMAN_BLOCKS}` as const;
export const E2E_LINK_RELEASED_ID =
	`link_${E2E_TASK_MIRROR_RELEASED_BLOCKER}-blocks-${E2E_TASK_CONSUMER_RELEASED}` as const;

// ─── More projects (settings picker states; census-only) ───────────────────

/**
 * Project mapped to `f0rbit/forbit-astro`, which has never been reconciled —
 * the settings picker's "first sync pending" line (census `repo-sync-pending`).
 */
export const E2E_INBOX_PENDING_PROJECT_ID = "e2e-inbox-sync-pending" as const;
/**
 * Project whose `repo_url` names a repo that is NOT in any github app
 * installation — the picker's "not in your github app" warning
 * (census `repo-not-in-app`).
 */
export const E2E_INBOX_UNLISTED_PROJECT_ID = "e2e-inbox-unlisted" as const;
export const E2E_INBOX_UNLISTED_REPO = "f0rbit/ghost-repo" as const;

// ─── Second user (D7's "no installations" state) ────────────────────────────

/**
 * A second devpad user with a session but ZERO installations. Needed because
 * the pre-existing "no-github" session belongs to the E2E user (who HAS
 * installations), so it can never render the empty /account section.
 */
export const E2E_USER_NO_INSTALLATIONS = "e2e-user-no-installations" as const;
export const E2E_SESSION_NO_INSTALLATIONS = "e2e-session-no-installations" as const;
