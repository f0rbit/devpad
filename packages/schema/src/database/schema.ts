import { relations, sql } from "drizzle-orm";
import { index, int, integer, primaryKey, sqliteTable, text, unique, uniqueIndex } from "drizzle-orm/sqlite-core";
import type {
	ActionData,
	ApplyLogResponse,
	ExternalRef,
	ExternalTarget,
	HookActionStored,
	HookTrigger,
	InstallationPermissions,
	IssueLabels,
	ResolvedGates,
	ResolvedRollout,
	ScanDiffResult,
	ScanParsedTask,
	ScriptNameOverrides,
	StageEventPayload,
	TaskEventPayload,
} from "../validation.js";
export const timestamps = () => ({
	created_at: text("created_at").notNull().default(sql`(CURRENT_TIMESTAMP)`),
	updated_at: text("updated_at").notNull().default(sql`(CURRENT_TIMESTAMP)`),
});

export const deleted = () => ({
	deleted: int("deleted", { mode: "boolean" }).notNull().default(false),
});

export const provenance = () => ({
	created_by: text("created_by", { enum: ["user", "api", "github"] })
		.notNull()
		.default("user"),
	modified_by: text("modified_by", { enum: ["user", "api", "github"] })
		.notNull()
		.default("user"),
	protected: int("protected", { mode: "boolean" }).notNull().default(false),
});

export const owner_id = () => ({
	owner_id: text("owner_id")
		.notNull()
		.references(() => user.id),
});

export const id = (prefix: string) => ({
	id: text("id")
		.primaryKey()
		.$defaultFn(() => `${prefix}_${crypto.randomUUID()}`),
});

export const entity = (prefix: string) => ({
	...id(prefix),
	...timestamps(),
	...deleted(),
	...provenance(),
});

export const owned_entity = (prefix: string) => ({
	...entity(prefix),
	...owner_id(),
});
export const user = sqliteTable("user", {
	id: text("id")
		.primaryKey()
		.$defaultFn(() => `user_${crypto.randomUUID()}`),
	github_id: integer("github_id"),
	name: text("name"),
	email: text("email").unique(),
	email_verified: text("email_verified"), // timestamp
	image_url: text("image_url"),
	task_view: text("task_view", { enum: ["list", "grid"] })
		.notNull()
		.default("list"),
});

export const session = sqliteTable("session", {
	id: text("id").notNull().primaryKey(),
	userId: text("user_id")
		.notNull()
		.references(() => user.id),
	expiresAt: integer("expires_at").notNull(),
	access_token: text("access_token"),
});

export const api_keys = sqliteTable("api_keys", {
	...id("apikey"),
	user_id: text("user_id")
		.notNull()
		.references(() => user.id),
	key_hash: text("key_hash").notNull().unique(),
	name: text("name"),
	note: text("note"),
	scope: text("scope", { enum: ["devpad", "blog", "media", "pulse", "all"] })
		.notNull()
		.default("all"),
	// v2.4 (task A3.1): nullable project scope. `null` = legacy all-projects
	// key, behaves exactly as before. Non-null keys are rejected by the
	// scope guard (`packages/worker/src/middleware/scope-guard.ts`) on any
	// resource belonging to a different project.
	project_id: text("project_id").references(() => project.id),
	enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
	last_used_at: text("last_used_at"),
	...timestamps(),
	deleted: integer("deleted", { mode: "boolean" }).notNull().default(false),
});

export const project = sqliteTable("project", {
	...owned_entity("project"),
	project_id: text("project_id").notNull(),
	name: text("name").notNull(),
	description: text("description"),
	specification: text("specification"),
	repo_url: text("repo_url"),
	repo_id: integer("repo_id"),
	icon_url: text("icon_url"),
	status: text("status", { enum: ["DEVELOPMENT", "PAUSED", "RELEASED", "LIVE", "FINISHED", "ABANDONED", "STOPPED"] })
		.notNull()
		.default("DEVELOPMENT"),
	link_url: text("link_url"),
	link_text: text("link_text"),
	visibility: text("visibility", { enum: ["PUBLIC", "PRIVATE", "HIDDEN", "ARCHIVED", "DRAFT", "DELETED"] })
		.notNull()
		.default("PRIVATE"),
	current_version: text("current_version"),
	scan_branch: text("scan_branch"),
	// v2.4 (task A3.6) — per-project opt-in, OFF by default: a merged PR
	// completes its linked task automatically via the GitHub App inbound
	// webhook. Diff-linked status because agents are unreliable narrators.
	github_autoclose: integer("github_autoclose", { mode: "boolean" }).notNull().default(false),
});

// v2.5 (canvas home, task P3.1) — per-project canvas view state: pinned node
// positions + any future layout overrides. A projection over D1's real graph
// data, not a second source of truth for task state — `layout` holds only
// presentation (where a node sits, whether it's pinned), never task fields.
// Last-write-wins: `updated_at` is bumped on every PUT, no merge/versioning.
export const project_view_state = sqliteTable("project_view_state", {
	project_id: text("project_id")
		.primaryKey()
		.references(() => project.id),
	layout: text("layout", { mode: "json" }).notNull().$type<ProjectViewLayout>(),
	updated_at: text("updated_at").notNull().default(sql`(CURRENT_TIMESTAMP)`),
});

export type ProjectViewPin = { x: number; y: number };
export type ProjectViewLayout = { pins: Record<string, ProjectViewPin> };

const ACTIONS = [
	"CREATE_TASK",
	"UPDATE_TASK",
	"DELETE_TASK",
	"CREATE_PROJECT",
	"UPDATE_PROJECT",
	"DELETE_PROJECT",
	"CREATE_TAG",
	"UPDATE_TAG",
	"DELETE_TAG",
	"CREATE_GOAL",
	"UPDATE_GOAL",
	"DELETE_GOAL",
	"CREATE_MILESTONE",
	"UPDATE_MILESTONE",
	"DELETE_MILESTONE",
	"CREATE_CHECKLIST",
	"UPDATE_CHECKLIST",
	"DELETE_CHECKLIST",
	// v2.4 (task A4.5) — audit row for every stage transition, gated or
	// overridden. Written regardless of auth_channel so the AI Activity Feed
	// (`channel` column) can distinguish an agent-driven override.
	"ADVANCE_STAGE",
] as const;

export type ActionType = (typeof ACTIONS)[number];

export const action = sqliteTable("action", {
	...owned_entity("action"),
	type: text("type", { enum: ACTIONS }).notNull(),
	description: text("description").notNull(),
	data: text("data", { mode: "json" }).$type<ActionData>(),
	channel: text("channel", { enum: ["user", "api"] })
		.notNull()
		.default("user"),
});

export const tracker_result = sqliteTable("tracker_result", {
	id: integer("id").primaryKey({ autoIncrement: true }),
	project_id: text("project_id")
		.notNull()
		.references(() => project.id),
	created_at: text("created_at").notNull().default(sql`(CURRENT_TIMESTAMP)`),
	data: text("data", { mode: "json" }).$type<ScanParsedTask[]>().notNull(),
	accepted: integer("accepted", { mode: "boolean" }).notNull().default(false),
});

export const todo_updates = sqliteTable("todo_updates", {
	id: integer("id").primaryKey({ autoIncrement: true }),
	project_id: text("project_id")
		.notNull()
		.references(() => project.id),
	created_at: text("created_at").notNull().default(sql`(CURRENT_TIMESTAMP)`),
	old_id: integer("old_id").references(() => tracker_result.id),
	new_id: integer("new_id")
		.notNull()
		.references(() => tracker_result.id),
	data: text("data", { mode: "json" }).$type<ScanDiffResult[]>().notNull(),
	status: text("status", { enum: ["PENDING", "ACCEPTED", "REJECTED", "IGNORED"] })
		.notNull()
		.default("PENDING"),
	branch: text("branch"),
	commit_sha: text("commit_sha"),
	commit_msg: text("commit_msg"),
	commit_url: text("commit_url"),
});

export const update_tracker_relations = relations(todo_updates, ({ one }) => ({
	old: one(tracker_result, { fields: [todo_updates.old_id], references: [tracker_result.id] }),
	new: one(tracker_result, { fields: [todo_updates.new_id], references: [tracker_result.id] }),
}));

export const milestone = sqliteTable("milestone", {
	...entity("milestone"),
	project_id: text("project_id")
		.notNull()
		.references(() => project.id),
	name: text("name").notNull(),
	description: text("description"),
	target_time: text("target_time"),
	target_version: text("target_version"),
	finished_at: text("finished_at"),
	after_id: text("after_id"),
});

export const goal = sqliteTable("goal", {
	...entity("goal"),
	milestone_id: text("milestone_id")
		.notNull()
		.references(() => milestone.id),
	name: text("name").notNull(),
	description: text("description"),
	target_time: text("target_time"),
	finished_at: text("finished_at"),
});

// ---------------------------------------------------------------------------
// v2.4 graph primitives — hierarchy/ordering/OCC columns on `task`, the
// single typed edge table, rollup cache, and apply idempotency ledger.
// ---------------------------------------------------------------------------

export const GRAPH_DEPTH_CAP = 8;
export const GRAPH_CHILDREN_CAP = 100;

// v2.4 (task A5.1) — `milestone`/`goal` are the fold targets: the frozen
// `milestone`/`goal` tables are backfilled into task rows of these exact
// kinds so compat projections (`services/milestones.ts`, `services/goals.ts`)
// can filter by `kind` instead of guessing which `phase`-kind tasks used to
// be goals. This is a TS-only enum change — the `kind` column has never had
// a DB-level CHECK constraint (see every prior `ALTER TABLE task ADD kind`
// migration), so extending it produces a no-op `drizzle-kit generate` diff.
export const TASK_KINDS = ["task", "phase", "approval", "human", "milestone", "goal"] as const;
export type TaskKind = (typeof TASK_KINDS)[number];

// devpad-inbox (AD-12) — the kinds ONLY a human may complete. `approval` is
// the v2.4 signoff node; `human` is a "needs you" blocker (e.g. a filed
// upstream issue needs the owner's hands). Task 2.3 derives the SQL guard
// and the review-item surface from this constant — never inline the array.
export const HUMAN_ONLY_KINDS = ["approval", "human"] as const satisfies readonly TaskKind[];
export type HumanOnlyKind = (typeof HUMAN_ONLY_KINDS)[number];

export const COMPLETION_POLICIES = ["manual", "auto_children"] as const;
export type CompletionPolicy = (typeof COMPLETION_POLICIES)[number];

export const COMPLETED_VIA_VALUES = ["user", "api", "policy", "github"] as const;
export type CompletedVia = (typeof COMPLETED_VIA_VALUES)[number];

export const TASK_LINK_KINDS = ["blocks", "relates_to", "references", "discovered_from", "tracks_metric"] as const;
export type TaskLinkKind = (typeof TASK_LINK_KINDS)[number];

// v2.4 (task A4.5) — SDLC stage enum. `null` (the column default) means "not
// an SDLC-tracked node" — most tasks never opt in. `advance()` in
// `packages/core/src/services/docs/stage.ts` owns every transition.
export const SDLC_STAGES = ["ideate", "plan", "build", "review", "deploy", "live"] as const;
export type SdlcStage = (typeof SDLC_STAGES)[number];

export const task = sqliteTable(
	"task",
	{
		...owned_entity("task"),
		title: text("title").notNull(),
		progress: text("progress", { enum: ["UNSTARTED", "IN_PROGRESS", "COMPLETED"] })
			.notNull()
			.default("UNSTARTED"),
		visibility: text("visibility", { enum: ["PUBLIC", "PRIVATE", "HIDDEN", "ARCHIVED", "DRAFT", "DELETED"] })
			.notNull()
			.default("PRIVATE"),
		goal_id: text("goal_id").references(() => goal.id),
		project_id: text("project_id").references(() => project.id),
		description: text("description"),
		start_time: text("start_time"),
		end_time: text("end_time"),
		summary: text("summary"),
		codebase_task_id: text("codebase_task_id").references(() => codebase_tasks.id),
		priority: text("priority", { enum: ["LOW", "MEDIUM", "HIGH"] })
			.notNull()
			.default("LOW"),
		// graph columns (v2.4) — self-FK omitted deliberately (mirrors
		// checklist_item.parent_id): guarded writes in the graph service own
		// the invariant, not a DB-level FK constraint.
		parent_id: text("parent_id"),
		rank: text("rank").notNull().default(""),
		rev: integer("rev").notNull().default(0),
		kind: text("kind", { enum: TASK_KINDS }).notNull().default("task"),
		completion_policy: text("completion_policy", { enum: COMPLETION_POLICIES }).notNull().default("manual"),
		completed_via: text("completed_via", { enum: COMPLETED_VIA_VALUES }),
		claimed_by: text("claimed_by"),
		claimed_at: text("claimed_at"),
		// v2.4 (task A4.5) — nullable: opting a task into SDLC stage tracking is
		// per-task, not a blanket migration.
		stage: text("stage", { enum: SDLC_STAGES }),
	},
	table => [index("task_parent_id_idx").on(table.parent_id)],
);

export const task_link = sqliteTable(
	"task_link",
	{
		...entity("link"),
		src_id: text("src_id")
			.notNull()
			.references(() => task.id),
		dst_id: text("dst_id").references(() => task.id),
		kind: text("kind", { enum: TASK_LINK_KINDS }).notNull(),
		ref: text("ref", { mode: "json" }).$type<ExternalRef>(),
		note: text("note"),
	},
	table => [
		unique("task_link_unique").on(table.src_id, table.dst_id, table.kind),
		index("task_link_src_id_idx").on(table.src_id),
		index("task_link_dst_id_idx").on(table.dst_id),
	],
);

export const task_rollup = sqliteTable("task_rollup", {
	task_id: text("task_id")
		.primaryKey()
		.references(() => task.id),
	direct_done: integer("direct_done").notNull().default(0),
	direct_total: integer("direct_total").notNull().default(0),
	subtree_done: integer("subtree_done").notNull().default(0),
	subtree_total: integer("subtree_total").notNull().default(0),
});

export const apply_log = sqliteTable("apply_log", {
	idempotency_key: text("idempotency_key").primaryKey(),
	owner_id: text("owner_id")
		.notNull()
		.references(() => user.id),
	response: text("response", { mode: "json" }).$type<ApplyLogResponse>().notNull(),
	created_at: text("created_at").notNull().default(sql`(CURRENT_TIMESTAMP)`),
});

// task_event — the transactional outbox every graph mutation writes through
// (task A2.1). Every A1 structural/field mutation pairs its state change
// with exactly one row here, written atomically via `run_atomic` — see
// `packages/core/src/services/graph/outbox.ts` for the emission helper and
// the task-graph skill for the D1-atomicity caveat this inherits from `run_atomic`.
export const TASK_EVENT_KINDS = [
	"task.created",
	"task.updated",
	"task.completed",
	"task.reopened",
	"task.claimed",
	"edge.created",
	"edge.removed",
	"node.children_all_done",
	"policy.fired",
	"node.completion_stale",
	// v2.4 (task A4) — docs/annotation/signoff/stage events. Hooks can bind to
	// any of these exactly like a graph event; no new dispatch machinery.
	"doc.pushed",
	"thread.opened",
	"thread.resolved",
	"signoff.requested",
	"signoff.decided",
	"stage.advanced",
] as const;
export type TaskEventKind = (typeof TASK_EVENT_KINDS)[number];

export const TASK_EVENT_ACTORS = ["user", "api", "policy", "github"] as const;
export type TaskEventActor = (typeof TASK_EVENT_ACTORS)[number];

export const TASK_EVENT_DISPATCH_STATUSES = ["pending", "dispatched"] as const;
export type TaskEventDispatchStatus = (typeof TASK_EVENT_DISPATCH_STATUSES)[number];

export const task_event = sqliteTable(
	"task_event",
	{
		id: integer("id").primaryKey({ autoIncrement: true }),
		event_id: text("event_id")
			.notNull()
			.unique()
			.$defaultFn(() => `evt_${crypto.randomUUID()}`),
		kind: text("kind", { enum: TASK_EVENT_KINDS }).notNull(),
		subject_id: text("subject_id").notNull(),
		project_id: text("project_id"),
		actor: text("actor", { enum: TASK_EVENT_ACTORS }).notNull(),
		payload: text("payload", { mode: "json" }).$type<TaskEventPayload>().notNull(),
		occurred_at: text("occurred_at").notNull().default(sql`(CURRENT_TIMESTAMP)`),
		dispatch_status: text("dispatch_status", { enum: TASK_EVENT_DISPATCH_STATUSES }).notNull().default("pending"),
		dispatched_at: text("dispatched_at"),
	},
	(table) => [
		index("task_event_subject_id_idx").on(table.subject_id),
		index("task_event_dispatch_status_idx").on(table.dispatch_status),
	],
);

// ---------------------------------------------------------------------------
// v2.4 hooks (task A3.2) — project-scoped automation: a `hook` matches a set
// of task_event kinds (+ optional selector) and fires an action (webhook /
// vault / pipeline). `hook_delivery` is the idempotency ledger: its PK is a
// deterministic hash of (event_id, hook_id), so replaying the same queue
// message twice is a no-op INSERT OR IGNORE rather than app-level dedup.
// ---------------------------------------------------------------------------

export const hook = sqliteTable(
	"hook",
	{
		...entity("hook"),
		project_id: text("project_id")
			.notNull()
			.references(() => project.id),
		enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
		// HookTrigger: { kinds: TaskEventKind[], selector: { subject_kind?, tag?, ancestor_id? } }
		trigger: text("trigger", { mode: "json" }).$type<HookTrigger>().notNull(),
		// HookAction: { kind: "webhook", url, secret_encrypted? } | { kind: "vault", scope, op, args? } | { kind: "pipeline", package_id }
		action: text("action", { mode: "json" }).$type<HookActionStored>().notNull(),
	},
	(table) => [index("hook_project_id_idx").on(table.project_id)],
);

export const HOOK_DELIVERY_STATUSES = ["pending", "delivered", "failed_transient", "failed_permanent"] as const;
export type HookDeliveryStatus = (typeof HOOK_DELIVERY_STATUSES)[number];

export const hook_delivery = sqliteTable(
	"hook_delivery",
	{
		// PK = sha256(`${event_id}:${hook_id}`) — see hooks/dispatch.ts's
		// `hook_delivery_id`. Never generated any other way.
		id: text("id").primaryKey(),
		hook_id: text("hook_id")
			.notNull()
			.references(() => hook.id),
		event_id: text("event_id").notNull(),
		status: text("status", { enum: HOOK_DELIVERY_STATUSES }).notNull().default("pending"),
		attempts: integer("attempts").notNull().default(0),
		last_error: text("last_error"),
		...timestamps(),
	},
	(table) => [
		index("hook_delivery_hook_id_idx").on(table.hook_id),
		index("hook_delivery_status_idx").on(table.status),
	],
);

// ---------------------------------------------------------------------------
// v2.4 GitHub App inbound (task A3.6) — idempotency ledger for the webhook
// receiver. PK = sha256(`${delivery_guid}:${raw_body}`), copying the
// pipelines `events.ts` content-hash pattern: GitHub's own delivery GUID
// dedupes retries of the SAME payload, and the content hash catches the
// (rare) case of GitHub reusing a GUID with different content.
// ---------------------------------------------------------------------------

export const github_webhook_event = sqliteTable(
	"github_webhook_event",
	{
		id: text("id").primaryKey(),
		delivery_guid: text("delivery_guid").notNull(),
		event_type: text("event_type").notNull(),
		processed_at: text("processed_at").notNull().default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [index("github_webhook_event_delivery_guid_idx").on(table.delivery_guid)],
);

// ---------------------------------------------------------------------------
// devpad inbox — GitHub issue mirror (AD-3) + hourly reconcile state (AD-7).
// Multi-tenant from the start: one public App, installable by any devpad
// user on their own account or org; `github_installation` is the tenant
// binding and every mirror/sync row carries the installation id whose token
// reads it. `task_issue` is the mirror binding: one row per mirrored issue,
// keyed by the task it binds. `repo_id` (GitHub's numeric id) is the join
// key because it survives repo renames; `number` is only unique WITHIN a
// repo. The wire identity of an issue is `issue_ref` (`validation.ts`),
// never a copy of these columns — the binding is never stored twice.
// ---------------------------------------------------------------------------

export const GITHUB_ACCOUNT_TYPES = ["User", "Organization"] as const;
export type GithubAccountType = (typeof GITHUB_ACCOUNT_TYPES)[number];

export const GITHUB_REPOSITORY_SELECTIONS = ["all", "selected"] as const;
export type GithubRepositorySelection = (typeof GITHUB_REPOSITORY_SELECTIONS)[number];

export const github_installation = sqliteTable(
	"github_installation",
	{
		installation_id: integer("installation_id").primaryKey(),
		// Nullable: an installation is unclaimed until a devpad user verifies
		// ownership — `claimed_at` records when that happened.
		user_id: text("user_id").references(() => user.id),
		// The claimant's GitHub login at claim time (AD-23). A later login
		// rename never rewrites it; liveness checks resolve the claimant by
		// numeric `account_id`-style ids, never by this string.
		claimed_login: text("claimed_login"),
		account_id: integer("account_id").notNull(),
		account_login: text("account_login").notNull(),
		account_type: text("account_type", { enum: GITHUB_ACCOUNT_TYPES }).notNull(),
		repository_selection: text("repository_selection", { enum: GITHUB_REPOSITORY_SELECTIONS }).notNull(),
		permissions: text("permissions", { mode: "json" }).$type<InstallationPermissions>().notNull(),
		suspended_at: text("suspended_at"),
		claimed_at: text("claimed_at"),
		// AD-23 — last org-admin/membership re-check (24h cadence from the
		// reconcile tick). NULL on user-account installations (nothing to
		// re-check) and on never-re-checked org claims.
		membership_checked_at: text("membership_checked_at"),
		deleted_at: text("deleted_at"),
		rate_remaining: integer("rate_remaining"),
		rate_limit: integer("rate_limit"),
		rate_reset_at: text("rate_reset_at"),
		...timestamps(),
	},
	(table) => [index("github_installation_user_id_idx").on(table.user_id)],
);

export const TASK_ISSUE_STATES = ["open", "closed"] as const;
export type TaskIssueState = (typeof TASK_ISSUE_STATES)[number];

export const TASK_ISSUE_COMPLETE_ON = ["closed", "released"] as const;
export type TaskIssueCompleteOn = (typeof TASK_ISSUE_COMPLETE_ON)[number];

// AD-6 — the task fields a GitHub mirror OWNS while it is attached: the App
// webhook writes them from upstream state, so a user/agent edit of a
// locked field is rejected with 409 `github_owned` (see
// `services/graph/ownership.ts`'s `owned_field_violations`). `locked_fields`
// on every task read is exactly this list while the mirror is active, and
// empty once `detached_at` is set. Lives next to the mirror binding it
// governs; the write-side service imports it from here.
export const GITHUB_OWNED_TASK_FIELDS = ["title", "description"] as const;
export type GithubOwnedTaskField = (typeof GITHUB_OWNED_TASK_FIELDS)[number];

export const task_issue = sqliteTable(
	"task_issue",
	{
		task_id: text("task_id")
			.primaryKey()
			.references(() => task.id),
		installation_id: integer("installation_id")
			.notNull()
			.references(() => github_installation.installation_id),
		repo_id: integer("repo_id").notNull(),
		repo: text("repo").notNull(),
		number: integer("number").notNull(),
		url: text("url").notNull(),
		node_id: text("node_id").notNull(),
		state: text("state", { enum: TASK_ISSUE_STATES }).notNull(),
		state_reason: text("state_reason"),
		labels: text("labels", { mode: "json" }).$type<IssueLabels>().notNull(),
		author_login: text("author_login"),
		author_association: text("author_association"),
		// AD-25 — the devpad channel that FILED this issue (`file_upstream`).
		// Nullable: null means devpad did not file it (backfill/webhook rows).
		// Existing rows stay null, so earlier bot-filed issues become
		// untrusted — fail closed.
		filed_via: text("filed_via", { enum: ["user", "api"] }),
		comments: integer("comments").notNull().default(0),
		gh_updated_at: text("gh_updated_at"),
		// Nullable: an App uninstall or repo removal DETACHES the mirror —
		// the row stays and its GitHub-owned fields unlock, never deleted.
		detached_at: text("detached_at"),
		complete_on: text("complete_on", { enum: TASK_ISSUE_COMPLETE_ON }).notNull().default("closed"),
		// When the issue was closed on GitHub (its `closed_at`, falling back to
		// the close event's `updated_at`); cleared on reopen. The released-mode
		// sweep compares it to a release's `published_at`.
		closed_at: text("closed_at"),
		synced_at: text("synced_at").notNull(),
	},
	// AD-22 — mirror identity is "the ACTIVE row for (repo_id, number)". The
	// partial unique index lets detached history coexist with a live mirror
	// (supersede/re-attach never loses the old row); the plain index serves
	// detached lookups. Writes resolve unique-index races by re-reading the
	// winner, never by retrying.
	(table) => [
		uniqueIndex("task_issue_active_repo_number_uniq")
			.on(table.repo_id, table.number)
			.where(sql`detached_at IS NULL`),
		index("task_issue_repo_number_idx").on(table.repo_id, table.number),
	],
);

// AD-7 — per-repo reconcile cursor for the hourly ETag sweep. One row per
// mapped repo; the 5-min cron picks repos whose `last_reconciled_at` is
// stale and issues ONE list call with `If-None-Match`. `project_id` stays
// nullable: an unmapped repo is still tracked so it can be listed in the
// digest. Rate state lives on the installation (shared quota pool), not
// here. `removed_at` marks a repo removed from the installation — the row
// stays for the digest, like `task_issue.detached_at`.
export const github_repo_sync = sqliteTable(
	"github_repo_sync",
	{
		repo_id: integer("repo_id").primaryKey(),
		installation_id: integer("installation_id")
			.notNull()
			.references(() => github_installation.installation_id, { onDelete: "cascade" }),
		repo: text("repo").notNull(),
		project_id: text("project_id").references(() => project.id),
		etag: text("etag"),
		since: text("since"),
		backfilled_at: text("backfilled_at"),
		backfill_page: integer("backfill_page"),
		last_reconciled_at: text("last_reconciled_at"),
		removed_at: text("removed_at"),
		open_count: integer("open_count"),
		// AD-22 — nullable: unknown until an installation repo payload (or
		// `bind_repo_sync`) reports `repository.private`.
		private: integer("private", { mode: "boolean" }),
		// AD-26 — per-repo rolling-hour mirror-create budget. `mirror_window_
		// start` is the window's open timestamp; the guarded consume UPDATE
		// rolls it when it is older than 1h. `throttled_count` records the
		// issues beyond the cap — counted, never lost.
		mirror_window_start: text("mirror_window_start"),
		mirror_window_count: integer("mirror_window_count").notNull().default(0),
		throttled_count: integer("throttled_count").notNull().default(0),
		created_at: text("created_at").notNull().default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [index("github_repo_sync_reconcile_idx").on(table.installation_id, table.last_reconciled_at)],
);

// AD-13 — GitHub releases mirrored per project, written ONLY by the
// `release.published` webhook branch (task 2.4). "Shipped" for a
// `complete_on:"released"` mirror means: an issue closed in this project
// whose close predates a non-prerelease release of the same repo. A repo
// that never publishes releases never completes that mode — file_upstream
// warns `no_releases_seen` computed from this table + the repo's
// `github_repo_sync.created_at`, with zero GitHub calls. The unique
// (repo_id, tag) makes duplicate webhook deliveries idempotent upserts.
// `repo_id` joins like everywhere else in the mirror area because it
// survives renames. Releases are immutable mirror rows — no updated_at.
export const project_release = sqliteTable(
	"project_release",
	{
		...id("release"),
		project_id: text("project_id")
			.notNull()
			.references(() => project.id),
		installation_id: integer("installation_id").notNull().references(() => github_installation.installation_id),
		repo_id: integer("repo_id").notNull(),
		tag: text("tag").notNull(),
		name: text("name"),
		published_at: text("published_at").notNull(),
		target_commitish: text("target_commitish"),
		prerelease: integer("prerelease", { mode: "boolean" }).notNull().default(false),
		created_at: text("created_at").notNull().default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [uniqueIndex("project_release_repo_tag_uniq").on(table.repo_id, table.tag)],
);

// AD-11 (task 3.1) — server-side inbox dismissals. `item_key` is the
// stable `<kind>:<subject id>` identity every inbox item carries (see
// `@devpad/schema/inbox`), so a dismissal survives repolls, reset answers
// and daemon restarts. One row per (user, key) — dismissing twice is a
// no-op upsert (`INSERT … ON CONFLICT DO NOTHING`), never an error.
// Rows are never pruned: a dismissed key must stay hidden even after the
// events that produced the item are retained out.
export const inbox_dismissal = sqliteTable(
	"inbox_dismissal",
	{
		user_id: text("user_id")
			.notNull()
			.references(() => user.id),
		item_key: text("item_key").notNull(),
		dismissed_at: text("dismissed_at").notNull().default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [uniqueIndex("inbox_dismissal_user_key_uniq").on(table.user_id, table.item_key)],
);

// ---------------------------------------------------------------------------
// v2.4 docs + annotations + signoff (task A4) — the human-in-the-loop
// backend. `document` rows are a thin DB-side index over corpus-versioned
// HTML content (the annotated doc IS the artifact, per the locked decision);
// `annotation_thread` is a REBUILDABLE cache of the thread markers embedded
// in the head version's HTML — never a second source of truth, always
// reconstructible from the doc itself (`packages/core/src/services/docs/threads.ts`);
// `signoff` is the generalized human-approval ledger a `kind:"approval"`
// task node projects into the graph.
// ---------------------------------------------------------------------------

export const DOCUMENT_KINDS = ["plan", "design", "interface"] as const;
export type DocumentKind = (typeof DOCUMENT_KINDS)[number];

export const DOCUMENT_STATUSES = ["draft", "in_review", "approved"] as const;
export type DocumentStatus = (typeof DOCUMENT_STATUSES)[number];

export const document = sqliteTable(
	"document",
	{
		...entity("doc"),
		project_id: text("project_id")
			.notNull()
			.references(() => project.id),
		// Nullable subject node — a doc need not be tied to a specific task
		// (e.g. a project-level design doc).
		task_id: text("task_id").references(() => task.id),
		kind: text("kind", { enum: DOCUMENT_KINDS }).notNull(),
		title: text("title").notNull(),
		// Corpus version pointer cache — the DB never stores content, only the
		// latest corpus snapshot version for this document's dedicated store
		// (`docStoreId`). Null until the first push.
		head_version: text("head_version"),
		status: text("status", { enum: DOCUMENT_STATUSES }).notNull().default("draft"),
	},
	table => [index("document_project_id_idx").on(table.project_id), index("document_task_id_idx").on(table.task_id)],
);

export const THREAD_STATUSES = ["open", "addressed", "resolved", "orphaned"] as const;
export type ThreadStatus = (typeof THREAD_STATUSES)[number];

export const annotation_thread = sqliteTable(
	"annotation_thread",
	{
		...id("thread"),
		document_id: text("document_id")
			.notNull()
			.references(() => document.id),
		// The marker's own `id` field (embedded in the doc) — stable across
		// versions/re-anchoring, distinct from this row's own DB id.
		thread_id: text("thread_id").notNull(),
		status: text("status", { enum: THREAD_STATUSES }).notNull().default("open"),
		blocking: int("blocking", { mode: "boolean" }).notNull().default(false),
		...timestamps(),
	},
	table => [
		unique("annotation_thread_unique").on(table.document_id, table.thread_id),
		index("annotation_thread_document_id_idx").on(table.document_id),
		index("annotation_thread_status_idx").on(table.status),
	],
);

export const SIGNOFF_SUBJECT_KINDS = ["doc_version", "stage", "pipeline_gate"] as const;
export type SignoffSubjectKind = (typeof SIGNOFF_SUBJECT_KINDS)[number];

export const SIGNOFF_CHECKPOINTS = ["plan", "types", "design"] as const;
export type SignoffCheckpoint = (typeof SIGNOFF_CHECKPOINTS)[number];

export const SIGNOFF_DECISIONS = ["approved", "changes_requested", "auto"] as const;
export type SignoffDecision = (typeof SIGNOFF_DECISIONS)[number];

export const signoff = sqliteTable(
	"signoff",
	{
		...entity("signoff"),
		subject_kind: text("subject_kind", { enum: SIGNOFF_SUBJECT_KINDS }).notNull(),
		subject_id: text("subject_id").notNull(),
		checkpoint: text("checkpoint", { enum: SIGNOFF_CHECKPOINTS }).notNull(),
		// The `kind:"approval"` task node this checkpoint projects into the
		// graph — null only for the brief window before `request_checkpoint`
		// finishes creating it (never persisted mid-transaction in practice).
		task_id: text("task_id").references(() => task.id),
		decision: text("decision", { enum: SIGNOFF_DECISIONS }),
		decided_by: text("decided_by").references(() => user.id),
		decided_at: text("decided_at"),
		reason: text("reason"),
		content_hash: text("content_hash"),
	},
	table => [
		index("signoff_subject_idx").on(table.subject_kind, table.subject_id),
		index("signoff_task_id_idx").on(table.task_id),
	],
);

export const checklist = sqliteTable("checklist", {
	...entity("checklist"),
	task_id: text("task_id")
		.notNull()
		.references(() => task.id),
	name: text("name").notNull(),
});

export const checklist_item = sqliteTable("checklist_item", {
	...entity("checklist-item"),
	checklist_id: text("checklist_id")
		.notNull()
		.references(() => checklist.id),
	parent_id: text("parent_id"),
	name: text("name").notNull(),
	checked: int("checked", { mode: "boolean" }).notNull().default(false),
});

export const codebase_tasks = sqliteTable("codebase_tasks", {
	...entity("codebase-task"),
	branch: text("branch"),
	commit_sha: text("commit_sha"),
	commit_msg: text("commit_msg"),
	commit_url: text("commit_url"),
	type: text("type"),
	text: text("text"),
	file: text("file"),
	line: integer("line"),
	context: text("context", { mode: "json" }).$type<string[]>(),
	recent_scan_id: integer("recent_scan_id").references(() => tracker_result.id),
});

export const tag = sqliteTable(
	"tag",
	{
		...owned_entity("tag"),
		title: text("title").notNull(),
		color: text("color"),
		render: int("render", { mode: "boolean" }).notNull().default(true),
	},
	table => [unique("tag_unique").on(table.owner_id, table.title)]
);

export const task_tag = sqliteTable(
	"task_tag",
	{
		task_id: text("task_id")
			.notNull()
			.references(() => task.id),
		tag_id: text("tag_id")
			.notNull()
			.references(() => tag.id),
		// AD-25 — the channel that ADDED the tag; an untouched tag keeps its
		// provenance across later saves, so a user save never blesses an
		// API-added `inbox:auto`. Every write sets it explicitly; the default
		// exists only so pre-0032 rows fail closed.
		added_via: text("added_via", { enum: ["user", "api"] }).notNull().default("api"),
		...timestamps(),
	},
	table => [primaryKey({ columns: [table.task_id, table.tag_id] })]
);

export const commit_detail = sqliteTable("commit_detail", {
	sha: text("sha").primaryKey(),
	message: text("message").notNull(),
	url: text("url").notNull(),
	avatar_url: text("avatar_url"),
	author_user: text("author_user").notNull(),
	author_name: text("author_name"),
	author_email: text("author_email").notNull(),
	date: text("date").notNull(),
});

export const tag_config = sqliteTable("tag_config", {
	...id("tag_config"),
	project_id: text("project_id")
		.notNull()
		.references(() => project.id), // Foreign key to projects
	tag_id: text("tag_id")
		.notNull()
		.references(() => tag.id), // Foreign key to tags
	match: text("match").notNull(), // Match pattern for this tag
	...timestamps(),
});

export const ignore_path = sqliteTable("ignore_path", {
	...id("ignore_path"),
	project_id: text("project_id")
		.notNull()
		.references(() => project.id), // Foreign key to projects
	path: text("path").notNull(), // Ignore path
	...timestamps(),
});

// ---------------------------------------------------------------------------
// devpad/pipelines — deployment-pipeline data model (Phase 0)
// ---------------------------------------------------------------------------

export const ROLLOUT_SHAPES = ["gradual", "atomic"] as const;
export type RolloutShape = (typeof ROLLOUT_SHAPES)[number];

export const RUN_KINDS = ["deploy", "rollback"] as const;
export type RunKind = (typeof RUN_KINDS)[number];

export const RUN_STATUSES = ["queued", "deploying", "unconfirmed", "baking", "awaiting_approval", "rolling_back", "completed", "rolled_back", "failed", "cancelled", "superseded"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export const FORCED_ATOMIC_REASONS = ["do_migrations", "asset_affinity_none"] as const;
export type ForcedAtomicReason = (typeof FORCED_ATOMIC_REASONS)[number];

export const STAGE_EVENT_KINDS = ["deploy_started", "deploy_completed", "deploy_failed", "dispatch_requested", "dispatch_failed", "timed_out", "bake_started", "bake_completed", "gate_verdict", "approval_requested", "rollback_started", "rollback_completed", "warning", "error", "superseded"] as const;
export type StageEventKind = (typeof STAGE_EVENT_KINDS)[number];

export const APPROVAL_DECISIONS = ["approved", "denied"] as const;
export type ApprovalDecision = (typeof APPROVAL_DECISIONS)[number];

export const DEPLOY_MODES = ["orchestrated", "external"] as const;
export type DeployMode = (typeof DEPLOY_MODES)[number];

export const DISPATCH_STATUSES = ["claimed", "dispatched", "failed"] as const;
export type DispatchStatus = (typeof DISPATCH_STATUSES)[number];

export const pipeline_package = sqliteTable("pipeline_package", {
	...entity("pipeline-package"),
	owner_id: text("owner_id")
		.notNull()
		.references(() => user.id),
	name: text("name").notNull(),
	repo_url: text("repo_url"),
	default_template_ref: text("default_template_ref"),
	script_name_overrides: text("script_name_overrides", { mode: "json" }).$type<ScriptNameOverrides>(),
	project_id: text("project_id").references(() => project.id),
	// External deploy mode (#155): `external` packages let CI own the actual
	// deploys; the orchestrator only holds the manual staging→production
	// gate + run record. `external_target` carries repo/workflow/ref/timeout
	// + gate — parsed+validated by `external_target` at the service
	// boundary (raw JSON on the row is untrusted).
	deploy_mode: text("deploy_mode", { enum: DEPLOY_MODES }).notNull().default("orchestrated"),
	external_target: text("external_target", { mode: "json" }).$type<ExternalTarget>(),
	// Archived packages are hidden from lists and inert; history is kept.
	archived_at: text("archived_at"),
});

export const pipeline_run = sqliteTable("pipeline_run", {
	...entity("pipeline-run"),
	package_id: text("package_id")
		.notNull()
		.references(() => pipeline_package.id),
	// Exactly one of `version_set_id` / `commit_sha` is set — the invariant is
	// enforced in code (`run_target_of` in core runs.ts), not by a CHECK.
	version_set_id: text("version_set_id"),
	commit_sha: text("commit_sha"),
	shape: text("shape", { enum: ROLLOUT_SHAPES }).notNull(),
	kind: text("kind", { enum: RUN_KINDS }).notNull().default("deploy"),
	status: text("status", { enum: RUN_STATUSES }).notNull().default("queued"),
	current_stage: text("current_stage"),
	// Superseded runs (pipeline-supersede plan): set to the winning run's id
	// when a newer deploy run of the same package supersedes this one at the
	// same gate stage. Nullable, no FK — code is the only writer and always
	// names a real row; a self-FK via ALTER would force a table rebuild.
	superseded_by: text("superseded_by"),
	resolved_rollout: text("resolved_rollout", { mode: "json" }).$type<ResolvedRollout>().notNull(),
	resolved_gates: text("resolved_gates", { mode: "json" }).$type<ResolvedGates>().notNull(),
	forced_atomic_reason: text("forced_atomic_reason", { enum: FORCED_ATOMIC_REASONS }),
	started_at: text("started_at"),
	finished_at: text("finished_at"),
	// #160: human-readable failure reason, stamped when the run is driven
	// to `failed` (deploy_stage / rollback_run errors). Paired with a
	// `deploy_failed` stage event carrying the same text in its payload.
	error: text("error"),
});

export const pipeline_stage_event = sqliteTable(
	"pipeline_stage_event",
	{
		...id("pipeline-stage-event"),
		run_id: text("run_id")
			.notNull()
			.references(() => pipeline_run.id),
		stage_name: text("stage_name").notNull(),
		kind: text("kind", { enum: STAGE_EVENT_KINDS }).notNull(),
		payload: text("payload", { mode: "json" }).$type<StageEventPayload>(),
		ts: text("ts").notNull().default(sql`(CURRENT_TIMESTAMP)`),
		idempotency_hash: text("idempotency_hash"),
	},
	(table) => [
		uniqueIndex("idx_pipeline_stage_event_idem_uniq")
			.on(table.run_id, table.idempotency_hash)
			.where(sql`idempotency_hash IS NOT NULL`),
	],
);

export const pipeline_dispatch = sqliteTable(
	"pipeline_dispatch",
	{
		...id("pipeline-dispatch"),
		run_id: text("run_id")
			.notNull()
			.references(() => pipeline_run.id),
		stage_name: text("stage_name").notNull(),
		commit_sha: text("commit_sha").notNull(),
		status: text("status", { enum: DISPATCH_STATUSES }).notNull().default("claimed"),
		error: text("error"),
		requested_by: text("requested_by"),
		...timestamps(),
	},
	(table) => [unique("pipeline_dispatch_run_stage_unique").on(table.run_id, table.stage_name)],
);

export const pipeline_grant = sqliteTable("pipeline_grant", {
	...entity("pipeline-grant"),
	package_id: text("package_id")
		.notNull()
		.references(() => pipeline_package.id),
	stage_name: text("stage_name").notNull(),
	scope: text("scope").notNull(),
	granted_by: text("granted_by").references(() => user.id),
	granted_at: text("granted_at"),
	// Policy-table auto-approvals have no human grantor: `granted_by` stays
	// null (it carries a FK to `user.id`) and this flag marks the row.
	auto_approved: integer("auto_approved", { mode: "boolean" }).notNull().default(false),
});

export const pipeline_approval = sqliteTable("pipeline_approval", {
	...id("pipeline-approval"),
	run_id: text("run_id")
		.notNull()
		.references(() => pipeline_run.id),
	stage_name: text("stage_name").notNull(),
	decision: text("decision", { enum: APPROVAL_DECISIONS }),
	reason: text("reason"),
	decided_by: text("decided_by").references(() => user.id),
	decided_at: text("decided_at"),
	...timestamps(),
});

export const pipeline_analysis_template = sqliteTable("pipeline_analysis_template", {
	...entity("pipeline-analysis-template"),
	owner_id: text("owner_id")
		.notNull()
		.references(() => user.id),
	name: text("name").notNull(),
	query_dsl: text("query_dsl", { mode: "json" }).$type<unknown>().notNull(),
	threshold_dsl: text("threshold_dsl", { mode: "json" }).$type<string>().notNull(),
	window_ms: integer("window_ms").notNull().default(600_000),
});

export const PIPELINE_OIDC_PROVIDERS = ["github"] as const;
export type PipelineOidcProvider = (typeof PIPELINE_OIDC_PROVIDERS)[number];

export const pipeline_oidc_trust = sqliteTable("pipeline_oidc_trust", {
	...entity("pipeline-oidc-trust"),
	owner_id: text("owner_id")
		.notNull()
		.references(() => user.id),
	provider: text("provider", { enum: PIPELINE_OIDC_PROVIDERS }).notNull().default("github"),
	github_owner: text("github_owner").notNull(),
	repo_pattern: text("repo_pattern").notNull().default("*"),
	allowed_refs: text("allowed_refs", { mode: "json" }).$type<string[]>().notNull().default(sql`'[]'`),
	allowed_environments: text("allowed_environments", { mode: "json" }).$type<string[]>().notNull().default(sql`'[]'`),
	expected_audience: text("expected_audience").notNull(),
	allowed_actions: text("allowed_actions", { mode: "json" }).$type<string[]>().notNull().default(sql`'["artifacts:upload","runs:start"]'`),
	session_ttl_seconds: integer("session_ttl_seconds").notNull().default(900),
	last_used_at: text("last_used_at"),
	repository_id: text("repository_id"),
	repository_owner_id: text("repository_owner_id"),
});

// relations

export const user_relations = relations(user, ({ many }) => ({
	sessions: many(session),
	api_keys: many(api_keys),
	actions: many(action),
	tasks: many(task),
	tags: many(tag),
}));

export const session_relations = relations(session, ({ one }) => ({
	user: one(user, { fields: [session.userId], references: [user.id] }),
}));

export const api_keys_relations = relations(api_keys, ({ one }) => ({
	owner: one(user, { fields: [api_keys.user_id], references: [user.id] }),
}));

export const project_relations = relations(project, ({ one, many }) => ({
	owner: one(user, { fields: [project.owner_id], references: [user.id] }),
	tracker_results: many(tracker_result),
	milestones: many(milestone),
	todo_updates: many(todo_updates),
}));

export const action_relations = relations(action, ({ one }) => ({
	owner: one(user, { fields: [action.owner_id], references: [user.id] }),
}));

export const tracker_result_relations = relations(tracker_result, ({ one }) => ({
	project: one(project, { fields: [tracker_result.project_id], references: [project.id] }),
}));

export const todoUpdatesRelations = relations(todo_updates, ({ one }) => ({
	project: one(project, { fields: [todo_updates.project_id], references: [project.id] }),
	oldTrackerResult: one(tracker_result, { fields: [todo_updates.old_id], references: [tracker_result.id] }),
	newTrackerResult: one(tracker_result, { fields: [todo_updates.new_id], references: [tracker_result.id] }),
}));

export const milestone_relations = relations(milestone, ({ one, many }) => ({
	project: one(project, { fields: [milestone.project_id], references: [project.id] }),
	goals: many(goal),
}));

export const goal_relations = relations(goal, ({ one }) => ({
	milestone: one(milestone, { fields: [goal.milestone_id], references: [milestone.id] }),
}));

export const task_relations = relations(task, ({ one, many }) => ({
	owner: one(user, { fields: [task.owner_id], references: [user.id] }),
	goal: one(goal, { fields: [task.goal_id], references: [goal.id] }),
	codebase_task: one(codebase_tasks, { fields: [task.codebase_task_id], references: [codebase_tasks.id] }),
	checklists: many(checklist),
	outgoing_links: many(task_link, { relationName: "task_link_src" }),
	incoming_links: many(task_link, { relationName: "task_link_dst" }),
	rollup: one(task_rollup, { fields: [task.id], references: [task_rollup.task_id] }),
	issue: one(task_issue, { fields: [task.id], references: [task_issue.task_id] }),
}));

export const task_link_relations = relations(task_link, ({ one }) => ({
	src: one(task, { fields: [task_link.src_id], references: [task.id], relationName: "task_link_src" }),
	dst: one(task, { fields: [task_link.dst_id], references: [task.id], relationName: "task_link_dst" }),
}));

export const task_rollup_relations = relations(task_rollup, ({ one }) => ({
	task: one(task, { fields: [task_rollup.task_id], references: [task.id] }),
}));

export const task_issue_relations = relations(task_issue, ({ one }) => ({
	task: one(task, { fields: [task_issue.task_id], references: [task.id] }),
	installation: one(github_installation, {
		fields: [task_issue.installation_id],
		references: [github_installation.installation_id],
	}),
}));

export const github_installation_relations = relations(github_installation, ({ one }) => ({
	user: one(user, { fields: [github_installation.user_id], references: [user.id] }),
}));

export const github_repo_sync_relations = relations(github_repo_sync, ({ one }) => ({
	project: one(project, { fields: [github_repo_sync.project_id], references: [project.id] }),
	installation: one(github_installation, {
		fields: [github_repo_sync.installation_id],
		references: [github_installation.installation_id],
	}),
}));

export const project_release_relations = relations(project_release, ({ one }) => ({
	project: one(project, { fields: [project_release.project_id], references: [project.id] }),
	installation: one(github_installation, {
		fields: [project_release.installation_id],
		references: [github_installation.installation_id],
	}),
}));

export const task_event_relations = relations(task_event, ({ one }) => ({
	subject: one(task, { fields: [task_event.subject_id], references: [task.id] }),
}));

export const hook_relations = relations(hook, ({ one, many }) => ({
	project: one(project, { fields: [hook.project_id], references: [project.id] }),
	deliveries: many(hook_delivery),
}));

export const hook_delivery_relations = relations(hook_delivery, ({ one }) => ({
	hook: one(hook, { fields: [hook_delivery.hook_id], references: [hook.id] }),
}));

export const checklist_relations = relations(checklist, ({ one, many }) => ({
	task: one(task, { fields: [checklist.task_id], references: [task.id] }),
	items: many(checklist_item),
}));

export const checklist_item_relations = relations(checklist_item, ({ one }) => ({
	checklist: one(checklist, { fields: [checklist_item.checklist_id], references: [checklist.id] }),
}));

export const tag_relations = relations(tag, ({ one }) => ({
	owner: one(user, { fields: [tag.owner_id], references: [user.id] }),
}));

export const task_tag_relations = relations(task_tag, ({ one }) => ({
	task: one(task, { fields: [task_tag.task_id], references: [task.id] }),
	tag: one(tag, { fields: [task_tag.tag_id], references: [tag.id] }),
}));

export const pipeline_package_relations = relations(pipeline_package, ({ one, many }) => ({
	owner: one(user, { fields: [pipeline_package.owner_id], references: [user.id] }),
	runs: many(pipeline_run),
	grants: many(pipeline_grant),
}));

export const pipeline_run_relations = relations(pipeline_run, ({ one, many }) => ({
	package: one(pipeline_package, { fields: [pipeline_run.package_id], references: [pipeline_package.id] }),
	events: many(pipeline_stage_event),
	approvals: many(pipeline_approval),
	dispatches: many(pipeline_dispatch),
}));

export const pipeline_dispatch_relations = relations(pipeline_dispatch, ({ one }) => ({
	run: one(pipeline_run, { fields: [pipeline_dispatch.run_id], references: [pipeline_run.id] }),
}));

export const pipeline_stage_event_relations = relations(pipeline_stage_event, ({ one }) => ({
	run: one(pipeline_run, { fields: [pipeline_stage_event.run_id], references: [pipeline_run.id] }),
}));

export const pipeline_grant_relations = relations(pipeline_grant, ({ one }) => ({
	package: one(pipeline_package, { fields: [pipeline_grant.package_id], references: [pipeline_package.id] }),
	granted_by_user: one(user, { fields: [pipeline_grant.granted_by], references: [user.id] }),
}));

export const pipeline_approval_relations = relations(pipeline_approval, ({ one }) => ({
	run: one(pipeline_run, { fields: [pipeline_approval.run_id], references: [pipeline_run.id] }),
	decided_by_user: one(user, { fields: [pipeline_approval.decided_by], references: [user.id] }),
}));

export const pipeline_analysis_template_relations = relations(pipeline_analysis_template, ({ one }) => ({
	owner: one(user, { fields: [pipeline_analysis_template.owner_id], references: [user.id] }),
}));

export const pipeline_oidc_trust_relations = relations(pipeline_oidc_trust, ({ one }) => ({
	owner: one(user, { fields: [pipeline_oidc_trust.owner_id], references: [user.id] }),
}));

export const document_relations = relations(document, ({ one, many }) => ({
	project: one(project, { fields: [document.project_id], references: [project.id] }),
	task: one(task, { fields: [document.task_id], references: [task.id] }),
	threads: many(annotation_thread),
}));

export const annotation_thread_relations = relations(annotation_thread, ({ one }) => ({
	document: one(document, { fields: [annotation_thread.document_id], references: [document.id] }),
}));

export const signoff_relations = relations(signoff, ({ one }) => ({
	task: one(task, { fields: [signoff.task_id], references: [task.id] }),
	decided_by_user: one(user, { fields: [signoff.decided_by], references: [user.id] }),
}));
