/**
 * @module schema/inbox/wire
 *
 * Zod source of truth for the file-upstream surface (AD-14): the
 * `POST /issues/file-upstream` request body and its response union.
 * Consumed by the core service (it parses the request at the boundary and
 * builds responses to these shapes), the worker route, and the ApiClient
 * (`client.issues.fileUpstream` Zod-parses with the same schemas — a
 * contract-violating body is an ApiResult error, never a typed lie).
 *
 * The error path is a typed `repo_not_installed` ServiceError
 * (`@devpad/schema`'s errors.ts); `file_upstream_error_wire` is its HTTP
 * envelope for the route/CLI to parse.
 */

import { z } from "zod";
import { TASK_ISSUE_COMPLETE_ON } from "../database/schema.js";
import { FILE_UPSTREAM_AUTONOMY, github_repo, issue_ref } from "../validation.js";

/* ─── Request ────────────────────────────────────────────────────── */

// What the filed upstream work blocks: a specific task, a whole project, or
// the project mapped to a repo. Exactly one variant is given.
export const file_upstream_consumer = z.union([
	z.object({ task_id: z.string().min(1) }),
	z.object({ project_id: z.string().min(1) }),
	z.object({ repo: github_repo }),
]);
export type FileUpstreamConsumer = z.infer<typeof file_upstream_consumer>;

// AD-16's autonomy vocabulary moved to `validation.ts` (it now also backs
// `task_issue_read.autonomy`, AD-25); re-exported so `schema/inbox`'s
// surface is unchanged.
export { FILE_UPSTREAM_AUTONOMY, type FileUpstreamAutonomy } from "../validation.js";

export const file_upstream_needs_human = z.object({
	title: z.string().min(1).max(256),
	instructions: z.string().max(10000),
});
export type FileUpstreamNeedsHuman = z.infer<typeof file_upstream_needs_human>;

export const file_upstream_attach_to = z.object({
	repo: github_repo,
	number: z.number().int().positive(),
});
export type FileUpstreamAttachTo = z.infer<typeof file_upstream_attach_to>;

export const file_upstream_request = z.object({
	target_repo: github_repo,
	// L11 — bounded inputs: a GitHub issue title caps at 256 and a body at
	// 65536; 60000 leaves the footer budget (M4) inside GitHub's limit.
	title: z.string().min(1).max(256),
	body: z.string().max(60000),
	consumer: file_upstream_consumer,
	complete_on: z.enum(TASK_ISSUE_COMPLETE_ON).default("closed"),
	needs_human: file_upstream_needs_human.optional(),
	attach_to: file_upstream_attach_to.optional(),
	force_new: z.boolean().optional(),
});
export type FileUpstreamRequest = z.infer<typeof file_upstream_request>;
/** The caller-facing input: `complete_on` still optional (its `.default` applies at parse time). */
export type FileUpstreamRequestInput = z.input<typeof file_upstream_request>;

/* ─── Response union ─────────────────────────────────────────────── */

export const FILE_UPSTREAM_WARNINGS = ["no_releases_seen"] as const;
export type FileUpstreamWarning = (typeof FILE_UPSTREAM_WARNINGS)[number];

const file_upstream_warnings = z.array(z.enum(FILE_UPSTREAM_WARNINGS));

// A devpad task on the wire, trimmed to what a filing caller needs.
export const file_upstream_task_ref = z.object({
	id: z.string().min(1),
	title: z.string().min(1),
});
export type FileUpstreamTaskRef = z.infer<typeof file_upstream_task_ref>;

const issue_fields = {
	issue: issue_ref,
	issue_url: z.string().min(1),
};

// `filed` — a NEW issue was created; the mirror task always exists.
// `attached` — the consumer was linked to an existing issue (`attach_to`);
// the mirror task exists (freshly created or already mirrored).
// `filed_unlinked` — partial failure (AD-14): the issue exists but the
// mirror/link step did not complete; the retry is idempotent, so the mirror
// task may or may not exist yet.
const filed_fields = {
	...issue_fields,
	consumer_task: file_upstream_task_ref.nullable(),
	warnings: file_upstream_warnings,
};

export const file_upstream_filed = z.object({
	kind: z.literal("filed"),
	task: file_upstream_task_ref,
	...filed_fields,
});
export type FileUpstreamFiled = z.infer<typeof file_upstream_filed>;

export const file_upstream_attached = file_upstream_filed.extend({ kind: z.literal("attached") });
export type FileUpstreamAttached = z.infer<typeof file_upstream_attached>;

export const file_upstream_filed_unlinked = z.object({
	kind: z.literal("filed_unlinked"),
	task: file_upstream_task_ref.nullable(),
	...filed_fields,
});
export type FileUpstreamFiledUnlinked = z.infer<typeof file_upstream_filed_unlinked>;

// Dedupes against local open mirrors with zero GitHub calls (AD-14) — a
// duplicate answer creates nothing. `score` is the similarity metric the
// dedupe service computes (0..1).
export const file_upstream_duplicate_candidate = z.object({
	task_id: z.string().min(1),
	title: z.string().min(1),
	issue: issue_ref,
	score: z.number(),
});
export type FileUpstreamDuplicateCandidate = z.infer<typeof file_upstream_duplicate_candidate>;

export const file_upstream_duplicates = z.object({
	kind: z.literal("duplicates"),
	candidates: z.array(file_upstream_duplicate_candidate).min(1),
});
export type FileUpstreamDuplicates = z.infer<typeof file_upstream_duplicates>;

export const file_upstream_response = z.discriminatedUnion("kind", [
	file_upstream_filed,
	file_upstream_attached,
	file_upstream_duplicates,
	file_upstream_filed_unlinked,
]);
export type FileUpstreamResponse = z.infer<typeof file_upstream_response>;

/* ─── Error envelope (`repo_not_installed`) ──────────────────────── */

// The typed error lives in `@devpad/schema`'s errors.ts
// (`RepoNotInstalledError`); this is its HTTP envelope, shared by the route
// and the CLI (which exits 3 and prints the install URL).
export const file_upstream_error_wire = z.object({
	error: z.literal("repo_not_installed"),
	message: z.string().optional(),
	repo: github_repo,
	install_url: z.string().min(1),
});
export type FileUpstreamError = z.infer<typeof file_upstream_error_wire>;

/* ─── Inbox items (AD-11, task 3.1) ───────────────────────────────── */

export const inbox_autonomy = z.enum(FILE_UPSTREAM_AUTONOMY);
export type InboxAutonomy = z.infer<typeof inbox_autonomy>;

// The project an inbox item belongs to. `repo` is the mapped `owner/name`
// when the project has one. `null` for a `needs_you` task created without a
// project and for `unmapped_repo` (there is no project — that is the point).
export const inbox_project_ref = z.object({
	id: z.string().min(1),
	slug: z.string().min(1),
	repo: z.string().nullable(),
});
export type InboxProjectRef = z.infer<typeof inbox_project_ref>;

// The task an item points at — `url` is the in-app path. Always present
// EXCEPT on `unmapped_repo`, which is a repo listing, not a task.
export const inbox_task_ref = z.object({
	id: z.string().min(1),
	title: z.string().min(1),
	url: z.string().min(1),
});
export type InboxTaskRef = z.infer<typeof inbox_task_ref>;

// `key` is the stable dismissal identity (`<kind>:<subject id>`) — the
// client sends it verbatim to `POST /inbox/dismiss`, and the server keys
// `inbox_dismissal` on it. `changed_at` is the ISO timestamp of the latest
// state change the item reflects (normalised to ISO by the service even
// when the column stored the SQLite `CURRENT_TIMESTAMP` shape).
const inbox_item_common = {
	key: z.string().min(1),
	project: inbox_project_ref.nullable(),
	task: inbox_task_ref.nullable(),
	autonomy: inbox_autonomy,
	changed_at: z.string().min(1),
};

export const inbox_item_unblocked = z.object({
	kind: z.literal("unblocked"),
	...inbox_item_common,
	task: inbox_task_ref,
});
export type InboxItemUnblocked = z.infer<typeof inbox_item_unblocked>;

export const inbox_item_issue_opened = inbox_item_unblocked.extend({
	kind: z.literal("issue_opened"),
	issue: issue_ref,
	issue_url: z.string().min(1),
});
export type InboxItemIssueOpened = z.infer<typeof inbox_item_issue_opened>;

export const inbox_item_issue_reopened = inbox_item_issue_opened.extend({
	kind: z.literal("issue_reopened"),
});
export type InboxItemIssueReopened = z.infer<typeof inbox_item_issue_reopened>;

export const inbox_item_needs_you = inbox_item_unblocked.extend({
	kind: z.literal("needs_you"),
});
export type InboxItemNeedsYou = z.infer<typeof inbox_item_needs_you>;

export const inbox_item_shipped = inbox_item_issue_opened.extend({
	kind: z.literal("shipped"),
});
export type InboxItemShipped = z.infer<typeof inbox_item_shipped>;

// An installation repo with open issues that is not mapped to a project
// yet. Listed, never created (AD-11): `project` and `task` are null and
// `open_count` is the repo's synced open-issue count.
export const inbox_item_unmapped_repo = z.object({
	kind: z.literal("unmapped_repo"),
	key: z.string().min(1),
	project: z.null(),
	task: z.null(),
	autonomy: inbox_autonomy,
	changed_at: z.string().min(1),
	repo: github_repo,
	open_count: z.number().int().nonnegative(),
});
export type InboxItemUnmappedRepo = z.infer<typeof inbox_item_unmapped_repo>;

export const inbox_item = z.discriminatedUnion("kind", [
	inbox_item_unblocked,
	inbox_item_issue_opened,
	inbox_item_issue_reopened,
	inbox_item_needs_you,
	inbox_item_shipped,
	inbox_item_unmapped_repo,
]);
export type InboxItem = z.infer<typeof inbox_item>;
export type InboxItemKind = InboxItem["kind"];

/* ─── waiting on you ──────────────────────────────────────────────── */

export const INBOX_REVIEW_KINDS = ["pipeline_gate", "signoff", "annotation", "scan_diff"] as const;
export type InboxReviewKind = (typeof INBOX_REVIEW_KINDS)[number];

// A review-queue entry. NOT a member of `inbox_item`: installed clients parse
// that union strictly, so these travel in their own `reviews` field, only to
// clients that send `?include=reviews`. `review` stays an open string so a
// future sub-kind does not fail an older client's whole poll. `task` is the
// approval task of a sign-off, `path` a server-relative web page.
export const inbox_item_review = z.object({
	kind: z.literal("review"),
	review: z.string().min(1),
	key: z.string().min(1),
	title: z.string().min(1),
	project: inbox_project_ref.nullable(),
	task: inbox_task_ref.nullable(),
	path: z.string().min(1),
	autonomy: inbox_autonomy,
	changed_at: z.string().min(1),
});
export type InboxItemReview = z.infer<typeof inbox_item_review>;

/** Everything a local consumer lists. */
export type InboxEntry = InboxItem | InboxItemReview;

/* ─── `GET /inbox` wire ───────────────────────────────────────────── */

// `cursor` is the task_event high-water id the caller has already seen
// (integer). `reset: true` means the server answered from the FULL current
// set — no cursor was given, or the given cursor predates the retained
// `task_event` minimum (rows pruned underneath it), so the caller must
// replace its state wholesale and store the returned cursor.
export const inbox_list_wire = z.object({
	items: z.array(inbox_item),
	cursor: z.number().int().nonnegative().nullable(),
	reset: z.boolean(),
	// The full current set on every page; absent without `?include=reviews`.
	reviews: z.array(inbox_item_review).optional(),
});
export type InboxListWire = z.infer<typeof inbox_list_wire>;

export const inbox_dismiss_request = z.object({
	key: z.string().min(1),
});
export type InboxDismissRequest = z.infer<typeof inbox_dismiss_request>;

export const inbox_dismissed_wire = z.object({
	ok: z.literal(true),
	key: z.string().min(1),
});
export type InboxDismissedWire = z.infer<typeof inbox_dismissed_wire>;

/* ─── `GET /inbox/digest` wire ────────────────────────────────────── */

// A digest entry is a task-shaped pointer (used by the `unreleased` and
// `stale` groups — the item unions above carry the other groups). `key`
// follows the same `<kind>:<id>` dismissal scheme, so a digest consumer can
// dismiss through the same endpoint.
export const inbox_digest_entry = z.object({
	key: z.string().min(1),
	task: inbox_task_ref,
	project: inbox_project_ref.nullable(),
	changed_at: z.string().min(1),
});
export type InboxDigestEntry = z.infer<typeof inbox_digest_entry>;

export const inbox_digest_wire = z.object({
	unblocked: z.array(inbox_item_unblocked),
	needs_you: z.array(inbox_item_needs_you),
	// Merged-but-unreleased: an active `complete_on:"released"` mirror whose
	// issue is closed but whose task has not completed yet — waiting on the
	// repo's next release (AD-13).
	unreleased: z.array(inbox_digest_entry),
	// Open for more than 7 days with no task event in the window and no
	// claim (task 3.1's digest spec).
	stale: z.array(inbox_digest_entry),
	unmapped_repos: z.array(inbox_item_unmapped_repo),
	reviews: z.array(inbox_item_review).optional(),
});
export type InboxDigestWire = z.infer<typeof inbox_digest_wire>;
