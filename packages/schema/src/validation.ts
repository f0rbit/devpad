import { try_catch } from "@f0rbit/corpus";
import { createSelectSchema } from "drizzle-zod";
import { z } from "zod";
import {
	COMPLETED_VIA_VALUES,
	COMPLETION_POLICIES,
	DOCUMENT_KINDS,
	GITHUB_OWNED_TASK_FIELDS,
	RUN_STATUSES,
	SDLC_STAGES,
	SIGNOFF_CHECKPOINTS,
	SIGNOFF_DECISIONS,
	SIGNOFF_SUBJECT_KINDS,
	STAGE_EVENT_KINDS,
	task,
	task_link,
	TASK_EVENT_ACTORS,
	TASK_EVENT_KINDS,
	TASK_ISSUE_COMPLETE_ON,
	TASK_ISSUE_STATES,
	TASK_KINDS,
	TASK_LINK_KINDS,
	THREAD_STATUSES,
} from "./database/schema.js";

import { DESCRIPTION_DESCRIBE, SUMMARY_DESCRIBE } from "./summary.js";

export { slugify } from "./slug.js";

export const upsert_project = z.object({
	id: z.string().optional().nullable(),
	project_id: z.string(),
	owner_id: z.string().optional(),
	name: z.string(),
	description: z.string().nullable(),
	specification: z.string().nullable(),
	repo_url: z.string().nullable(),
	repo_id: z.number().nullable(),
	icon_url: z.string().nullable(),
	status: z
		.union([
			z.literal("DEVELOPMENT"),
			z.literal("PAUSED"),
			z.literal("RELEASED"),
			z.literal("LIVE"),
			z.literal("FINISHED"),
			z.literal("ABANDONED"),
			z.literal("STOPPED"),
		])
		.optional(),
	deleted: z.boolean().optional().default(false),
	link_url: z.string().nullable(),
	link_text: z.string().nullable(),
	visibility: z
		.union([
			z.literal("PUBLIC"),
			z.literal("PRIVATE"),
			z.literal("HIDDEN"),
			z.literal("ARCHIVED"),
			z.literal("DRAFT"),
			z.literal("DELETED"),
		])
		.optional(),
	current_version: z.string().nullable(),
	force: z.boolean().optional().describe("Override protection on user-modified entities"),
});

// Create-friendly input schema for the `devpad_projects_upsert` tool (CLI
// `projects create` + MCP), derived from `upsert_project` so the two never
// drift. Every nullable field is optional; the tool layer fills them (null on
// create, current values on update — see `normalise_project_upsert`) because
// schema-level `.default(null)` would also apply on updates, where the service
// writes every supplied field verbatim.
export const upsert_project_input = upsert_project.extend({
	project_id: upsert_project.shape.project_id
		.nullish()
		.describe("Project slug. Defaults to the slugified name when omitted"),
	description: upsert_project.shape.description.nullish(),
	specification: upsert_project.shape.specification.nullish(),
	repo_url: upsert_project.shape.repo_url.nullish(),
	repo_id: upsert_project.shape.repo_id.nullish(),
	icon_url: upsert_project.shape.icon_url.nullish(),
	link_url: upsert_project.shape.link_url.nullish(),
	link_text: upsert_project.shape.link_text.nullish(),
	current_version: upsert_project.shape.current_version.nullish(),
	// The route's `upsert_project` defaults an omitted `deleted` back to false,
	// so the tool must carry the previous row's value on updates — drop the
	// schema-level default here and let `normalise_project_upsert` fill it.
	deleted: upsert_project.shape.deleted.removeDefault(),
});

export const upsert_todo = z.object({
	id: z.string().optional().nullable(),
	title: z.string().optional(),
	summary: z.string().optional().nullable().describe(SUMMARY_DESCRIBE),
	description: z.string().optional().nullable().describe(DESCRIPTION_DESCRIBE),
	progress: z.union([z.literal("UNSTARTED"), z.literal("IN_PROGRESS"), z.literal("COMPLETED")]).optional(),
	visibility: z
		.union([
			z.literal("PUBLIC"),
			z.literal("PRIVATE"),
			z.literal("HIDDEN"),
			z.literal("ARCHIVED"),
			z.literal("DRAFT"),
			z.literal("DELETED"),
		])
		.optional(),
	start_time: z.string().optional().nullable(),
	end_time: z.string().optional().nullable(),
	priority: z.union([z.literal("LOW"), z.literal("MEDIUM"), z.literal("HIGH")]).optional(),
	owner_id: z.string(),
	project_id: z.string().optional().nullable(),
	goal_id: z.string().optional().nullable(),
	// v2.4 graph fields. `completed_via` is deliberately absent — it's
	// engine-owned (CompletionEngine, phase A2) and must never be settable
	// from client input.
	parent_id: z.string().optional().nullable(),
	rank: z.string().optional(),
	kind: z.union([z.literal("task"), z.literal("phase"), z.literal("approval"), z.literal("human")]).optional(),
	completion_policy: z.union([z.literal("manual"), z.literal("auto_children")]).optional(),
	force: z.boolean().optional().describe("Override protection on user-modified entities"),
});

export const update_action = z.union([
	z.literal("CONFIRM"),
	z.literal("UNLINK"),
	z.literal("CREATE"),
	z.literal("IGNORE"),
	z.literal("DELETE"),
	z.literal("COMPLETE"),
]);

export const upsert_tag = z.object({
	id: z.string().optional(),
	title: z.string(),
	color: z
		.union([
			z.literal("red"),
			z.literal("green"),
			z.literal("blue"),
			z.literal("yellow"),
			z.literal("purple"),
			z.literal("orange"),
			z.literal("teal"),
			z.literal("pink"),
			z.literal("gray"),
			z.literal("cyan"),
			z.literal("lime"),
		])
		.nullable()
		.optional(),
	deleted: z.boolean().optional().default(false),
	render: z.boolean().optional().default(true),
	owner_id: z.string(),
});

export const project_config = z.object({
	tags: z.array(
		z.object({
			name: z.string(),
			match: z.array(z.string()),
		}),
	),
	ignore: z.array(z.string()),
});

export const save_config_request = z.object({
	id: z.string(),
	config: project_config,
	scan_branch: z.string().optional(),
});

export const save_tags_request = z.array(upsert_tag);

export const update_user = z.object({
	id: z.string(),
	name: z.string().optional(),
	image_url: z.string().optional(),
	task_view: z.union([z.literal("list"), z.literal("grid")]).optional(),
});

export const config_schema = z.object({
	tags: z.array(
		z.object({
			name: z.string(),
			match: z.array(z.string()),
		}),
	),
	ignore: z.array(z.string().regex(/^[\s\S]*$/, "Invalid path")),
});

export const upsert_milestone = z.object({
	id: z.string().optional().nullable(),
	project_id: z.string(),
	name: z.string().min(1).max(200),
	description: z.string().nullable().optional(),
	target_time: z.string().nullable().optional(),
	target_version: z.string().nullable().optional(),
	finished_at: z.string().nullable().optional(),
	after_id: z.string().nullable().optional(),
	force: z.boolean().optional().describe("Override protection on user-modified entities"),
});

export const upsert_goal = z.object({
	id: z.string().optional().nullable(),
	milestone_id: z.string(),
	name: z.string().min(1).max(200),
	description: z.string().nullable().optional(),
	target_time: z.string().nullable().optional(),
	finished_at: z.string().nullable().optional(),
	force: z.boolean().optional().describe("Override protection on user-modified entities"),
});

// ---------------------------------------------------------------------------
// devpad/pipelines — Zod schemas (Phase 0)
// ---------------------------------------------------------------------------

export const rollout_shape = z.union([z.literal("gradual"), z.literal("atomic")]);
export type RolloutShapeZ = z.infer<typeof rollout_shape>;

export const run_kind = z.union([z.literal("deploy"), z.literal("rollback")]);
export type RunKindZ = z.infer<typeof run_kind>;

// Derived from the drizzle consts so a new status/kind cannot desync the
// two sources (pipeline-supersede plan).
export const run_status = z.enum(RUN_STATUSES);

export const forced_atomic_reason = z.union([z.literal("do_migrations"), z.literal("asset_affinity_none")]);

export const stage_event_kind = z.enum(STAGE_EVENT_KINDS);

export const approval_decision = z.union([z.literal("approved"), z.literal("denied")]);

export const deploy_mode = z.union([z.literal("orchestrated"), z.literal("external")]);

/** Git commit SHA (SHA-1): 40 hex chars. */
export const commit_sha = z.string().regex(/^[0-9a-f]{40}$/, "commit_sha must be a 40-hex SHA");

/**
 * External deploy target (#155). CI owns the actual deploys for these
 * packages; the orchestrator holds the manual staging→production gate and
 * the run record. `gate` is fixed `manual` for now but kept as a named
 * field so future gate types don't need a shape migration.
 */
/**
 * A pipeline package id: a name, optionally `@scope/`-prefixed. It is placed
 * in URL paths, so each part must start with a letter or digit.
 */
export const pipeline_package_id = z
	.string()
	.max(200)
	.regex(
		/^(@[a-zA-Z0-9][a-zA-Z0-9._-]*\/)?[a-zA-Z0-9][a-zA-Z0-9._-]*$/,
		"id must be a name or @scope/name using letters, digits, '.', '_' or '-'",
	);

export const external_target = z.object({
	repo: z.string().regex(/^[^/\s]+\/[^/\s]+$/, "repo must be owner/name"),
	workflow: z.string().min(1).describe("workflow file name, e.g. deploy.yml"),
	ref: z.string().min(1).default("main"),
	timeout_ms: z.number().int().positive().default(2_700_000),
	gate: z.object({ type: z.literal("manual") }).default({ type: "manual" }),
});
export type ExternalTarget = z.infer<typeof external_target>;
export type ExternalRef = z.infer<typeof external_ref>;

export const dispatch_status = z.union([z.literal("claimed"), z.literal("dispatched"), z.literal("failed")]);

// Scope format: {provider}:{action}[:{resource}]  e.g. anthropic:messages, github:read:my-org/*
export const grant_scope = z.string().regex(/^[a-z0-9_-]+:[a-z0-9_-]+(:[^\s]+)?$/, "Invalid scope format");

export const rollout_stage = z.object({
	name: z.string(),
	traffic: z.number().int().min(0).max(100),
	bake: z.string().nullable(),
});

export const resolved_rollout = z.discriminatedUnion("type", [
	z.object({
		type: z.literal("gradual"),
		stages: z.array(rollout_stage),
	}),
	z.object({
		type: z.literal("atomic"),
	}),
]);

export const gate_descriptor = z.discriminatedUnion("type", [
	z.object({ type: z.literal("manual") }),
	z.object({ type: z.literal("auto"), afterBake: z.boolean().optional() }),
	z.object({ type: z.literal("analysis"), template: z.string() }),
]);

export const resolved_gates = z.record(z.string(), gate_descriptor);

export const upsert_pipeline_package = z.object({
	id: z.string().optional().nullable(),
	owner_id: z.string(),
	name: z.string().min(1).max(200),
	repo_url: z.string().nullable().optional(),
	default_template_ref: z.string().nullable().optional(),
	script_name_overrides: z.record(z.string(), z.string()).nullable().optional(),
	project_id: z.string().nullable().optional(),
	deploy_mode: deploy_mode.optional(),
	external_target: external_target.nullable().optional(),
});

export const upsert_pipeline_run = z.object({
	id: z.string().optional().nullable(),
	package_id: z.string(),
	version_set_id: z.string().nullable(),
	commit_sha: commit_sha.nullable().optional(),
	shape: rollout_shape,
	kind: run_kind.optional(),
	status: run_status.optional(),
	current_stage: z.string().nullable().optional(),
	resolved_rollout: resolved_rollout,
	resolved_gates: resolved_gates,
	forced_atomic_reason: forced_atomic_reason.nullable().optional(),
	started_at: z.string().nullable().optional(),
	finished_at: z.string().nullable().optional(),
});

export const insert_pipeline_stage_event = z.object({
	run_id: z.string(),
	stage_name: z.string(),
	kind: stage_event_kind,
	payload: z.unknown().optional(),
});

export const upsert_pipeline_grant = z.object({
	id: z.string().optional().nullable(),
	package_id: z.string(),
	stage_name: z.string(),
	scope: grant_scope,
	granted_by: z.string().nullable().optional(),
	granted_at: z.string().nullable().optional(),
	auto_approved: z.boolean().optional(),
});

export const upsert_pipeline_approval = z.object({
	run_id: z.string(),
	stage_name: z.string(),
	decision: approval_decision.nullable().optional(),
	reason: z.string().nullable().optional(),
	decided_by: z.string().nullable().optional(),
	decided_at: z.string().nullable().optional(),
});

export const upsert_pipeline_dispatch = z.object({
	id: z.string().optional().nullable(),
	run_id: z.string(),
	stage_name: z.string(),
	commit_sha: commit_sha,
	status: dispatch_status.optional(),
	error: z.string().nullable().optional(),
	requested_by: z.string().nullable().optional(),
});

export const upsert_pipeline_analysis_template = z.object({
	id: z.string().optional(),
	owner_id: z.string().min(1),
	name: z.string().min(1).max(200),
	query_dsl: z.unknown(),
	threshold_dsl: z.string().min(1),
	window_ms: z.number().int().positive(),
});

export const pipeline_oidc_provider = z.literal("github");

export const upsert_pipeline_oidc_trust = z.object({
	id: z.string().optional().nullable(),
	owner_id: z.string(),
	provider: pipeline_oidc_provider.optional(),
	github_owner: z.string().min(1).max(200),
	repo_pattern: z.string().min(1).max(200).optional(),
	allowed_refs: z.array(z.string()).optional(),
	allowed_environments: z.array(z.string()).optional(),
	expected_audience: z.string().min(1),
	allowed_actions: z.array(z.string()).optional(),
	session_ttl_seconds: z.number().int().positive().optional(),
	last_used_at: z.string().nullable().optional(),
	repository_id: z.string().regex(/^\d+$/, "must be a numeric GitHub repository id").nullable().optional(),
	repository_owner_id: z.string().regex(/^\d+$/, "must be a numeric GitHub owner id").nullable().optional(),
});

// ---------------------------------------------------------------------------
// devpad/pipelines — Phase 2 schemas (webhook events, dashboard)
// ---------------------------------------------------------------------------

export const webhook_event_body = z.object({
	stage_name: z.string().min(1),
	kind: z.enum(STAGE_EVENT_KINDS),
	payload: z.unknown().optional(),
	idempotency_key: z.string().uuid(),
});
export type WebhookEventBody = z.infer<typeof webhook_event_body>;

export const dashboard_window_query = z.object({
	package_id: z.string().min(1),
	window_ms: z
		.number()
		.int()
		.positive()
		.default(24 * 60 * 60 * 1000),
});
export type DashboardWindowQuery = z.infer<typeof dashboard_window_query>;

const verdict_breakdown = z.object({
	pass: z.number().int().nonnegative(),
	fail: z.number().int().nonnegative(),
	pending: z.number().int().nonnegative(),
});

export const dashboard_response = z.object({
	run_counts: z.object({
		total: z.number().int().nonnegative(),
		completed: z.number().int().nonnegative(),
		failed: z.number().int().nonnegative(),
		cancelled: z.number().int().nonnegative(),
		rolled_back: z.number().int().nonnegative(),
		in_flight: z.number().int().nonnegative(),
	}),
	verdict_counts: z.object({
		manual: verdict_breakdown,
		auto: verdict_breakdown,
		analysis: verdict_breakdown,
	}),
	latency_p50_ms: z.number().nonnegative().nullable(),
	latency_p95_ms: z.number().nonnegative().nullable(),
	approval_turnaround_p50_ms: z.number().nonnegative().nullable(),
	rollback_rate: z.number().min(0).max(1).nullable(),
});
export type DashboardResponse = z.infer<typeof dashboard_response>;

// ---------------------------------------------------------------------------
// v2.4 graph primitives — external refs, task_link, batch apply
// ---------------------------------------------------------------------------

export const task_link_kind = z.enum(TASK_LINK_KINDS);

// devpad inbox — issue refs name ANY GitHub repo the caller has the App
// installed on: the App is public and multi-tenant, so ownership is checked
// at use time against the user's installations, never in the schema. The
// regex still enforces GitHub's name shapes: owner `^[A-Za-z0-9-]{1,39}$`
// (users + orgs, no underscores), repo name `^[A-Za-z0-9._-]{1,100}$`.
export const github_repo = z
	.string()
	.regex(
		/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/,
		"must be <owner>/<name> — owner [A-Za-z0-9-]{1,39}, repo [A-Za-z0-9._-]{1,100}",
	);
export type GithubRepo = z.infer<typeof github_repo>;

export const issue_ref = z.object({ type: z.literal("issue"), repo: github_repo, number: z.number().int().positive() });
export type IssueRef = z.infer<typeof issue_ref>;

export const external_ref = z.discriminatedUnion("type", [
	z.object({ type: z.literal("pr"), url: z.string().min(1) }),
	z.object({ type: z.literal("commit"), sha: z.string().min(1) }),
	z.object({ type: z.literal("file"), path: z.string().min(1) }),
	z.object({ type: z.literal("doc"), doc_id: z.string().min(1) }),
	z.object({ type: z.literal("metric"), name: z.string().min(1) }),
	z.object({ type: z.literal("pipeline_run"), run_id: z.string().min(1) }),
	// devpad inbox (AD-3) — the WIRE identity of a mirrored issue. The mirror
	// binding itself lives on `task_issue`; this ref is only API/MCP input and
	// the payload of `references` links to issues.
	issue_ref,
]);

export const upsert_task_link = z.object({
	id: z.string().optional().nullable(),
	src_id: z.string(),
	dst_id: z.string().nullable().optional(),
	kind: task_link_kind,
	ref: external_ref.nullable().optional(),
	note: z.string().nullable().optional(),
});

// v2.4 (task A5.4) — scanner ⇄ graph reconciliation. A scan-diff CREATE
// action's placement proposal: `parent_id` null means "fall back to project
// root" (no same-file match found); `proposing_task_id` is the existing task
// whose codebase_task shares the new item's file — the accept path draws a
// `discovered_from` edge from the new task to it. Attached to a `DiffResult`
// (`packages/core/src/services/scanner/types.ts`) as `proposal`, not nested
// under `data`, since it's about the NEW item's placement, orthogonal to the
// old/new diff info.
export const scan_diff_proposal = z.object({
	parent_id: z.string().nullable(),
	proposing_task_id: z.string().nullable(),
});

// Batch apply (task A1.4) — a Zod discriminated union of graph operations,
// with `$0`/`$1`… temp-handle strings letting one call reference a not-yet-
// created row's id from a later op in the same batch.
export const apply_op = z.discriminatedUnion("op", [
	z.object({
		op: z.literal("create"),
		handle: z.string().optional().describe("Temp handle (e.g. '$0') other ops in this batch may reference"),
		data: upsert_todo,
	}),
	z.object({ op: z.literal("update"), id: z.string(), base_rev: z.number().int(), data: upsert_todo.partial() }),
	z.object({ op: z.literal("reparent"), id: z.string(), parent_id: z.string().nullable(), base_rev: z.number().int() }),
	z.object({ op: z.literal("link"), link: upsert_task_link }),
	z.object({ op: z.literal("unlink"), id: z.string() }),
	z.object({ op: z.literal("claim"), id: z.string(), actor: z.string(), base_rev: z.number().int() }),
	z.object({ op: z.literal("complete"), id: z.string(), base_rev: z.number().int() }),
]);
export type ApplyOp = z.infer<typeof apply_op>;

export const apply_request = z.object({
	idempotency_key: z.string().min(1),
	base_revs: z.record(z.string(), z.number().int()).optional(),
	ops: z.array(apply_op).min(1),
});
export type ApplyRequest = z.infer<typeof apply_request>;

export const claim_request = z.object({ actor: z.string().min(1), base_rev: z.number().int() });
export type ClaimRequest = z.infer<typeof claim_request>;

export const done_request = z.object({ base_rev: z.number().int() });
export type DoneRequest = z.infer<typeof done_request>;

// ---------------------------------------------------------------------------
// task_event outbox payload (task A2.1) — one variant per TASK_EVENT_KINDS
// entry, refined by `kind` so a malformed payload for a given kind is a
// schema rejection, not a silent `unknown`.
// ---------------------------------------------------------------------------

export const task_event_actor = z.enum(TASK_EVENT_ACTORS);

export const task_event_payload = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("task.created"), title: z.string() }),
	z.object({ kind: z.literal("task.updated"), fields: z.array(z.string()) }),
	z.object({ kind: z.literal("task.completed"), via: z.enum(COMPLETED_VIA_VALUES) }),
	z.object({ kind: z.literal("task.reopened"), via: z.enum(COMPLETED_VIA_VALUES) }),
	z.object({ kind: z.literal("task.claimed"), actor: z.string() }),
	z.object({ kind: z.literal("edge.created"), link_kind: task_link_kind, dst_id: z.string().nullable() }),
	z.object({ kind: z.literal("edge.removed"), link_kind: task_link_kind, dst_id: z.string().nullable() }),
	z.object({ kind: z.literal("node.children_all_done") }),
	z.object({ kind: z.literal("policy.fired"), policy: z.enum(COMPLETION_POLICIES) }),
	z.object({ kind: z.literal("node.completion_stale"), child_id: z.string() }),
	z.object({ kind: z.literal("doc.pushed"), document_id: z.string(), version: z.string() }),
	z.object({ kind: z.literal("thread.opened"), document_id: z.string(), thread_id: z.string() }),
	z.object({ kind: z.literal("thread.resolved"), document_id: z.string(), thread_id: z.string() }),
	z.object({
		kind: z.literal("signoff.requested"),
		subject_kind: z.enum(SIGNOFF_SUBJECT_KINDS),
		subject_id: z.string(),
		checkpoint: z.enum(SIGNOFF_CHECKPOINTS),
	}),
	z.object({
		kind: z.literal("signoff.decided"),
		subject_kind: z.enum(SIGNOFF_SUBJECT_KINDS),
		subject_id: z.string(),
		checkpoint: z.enum(SIGNOFF_CHECKPOINTS),
		decision: z.enum(SIGNOFF_DECISIONS),
	}),
	z.object({
		kind: z.literal("stage.advanced"),
		from: z.enum(SDLC_STAGES).nullable(),
		to: z.enum(SDLC_STAGES),
		override: z.boolean(),
	}),
]);
export type TaskEventPayload = z.infer<typeof task_event_payload>;

// ---------------------------------------------------------------------------
// v2.4 docs + annotations + signoff + stage (task A4)
// ---------------------------------------------------------------------------

export const document_kind = z.enum(DOCUMENT_KINDS);

/** Pushes a new corpus version. Omit `document_id` to create a new document. */
export const push_doc_request = z.object({
	document_id: z.string().optional(),
	project_id: z.string(),
	task_id: z.string().nullable().optional(),
	kind: document_kind,
	title: z.string().min(1),
	html: z.string(),
});
export type PushDocRequest = z.infer<typeof push_doc_request>;

// The W3C trifecta anchor (locked decision 3 / option C1) — quote + ~32-char
// prefix/suffix + char offsets, carried redundantly so re-anchoring can
// verify structurally (offsets) and fall back to fuzzy quote matching.
export const thread_anchor = z.object({
	quote: z.string().min(1),
	prefix: z.string(),
	suffix: z.string(),
	start: z.number().int().nonnegative(),
	end: z.number().int().nonnegative(),
});
export type ThreadAnchor = z.infer<typeof thread_anchor>;

export const thread_entry = z.object({
	author: z.string().min(1),
	channel: z.enum(["user", "api"]),
	body: z.string().min(1),
	at: z.string(),
});
export type ThreadEntry = z.infer<typeof thread_entry>;

export const thread_status = z.enum(THREAD_STATUSES);

// The begin-marker's JSON payload — Zod-parsed on every read so a malformed
// or hostile marker becomes a typed orphan, never a crash or code execution.
export const thread_marker = z.object({
	id: z.string().min(1),
	anchor: thread_anchor,
	status: thread_status,
	blocking: z.boolean(),
	entries: z.array(thread_entry).min(1),
});
export type ThreadMarker = z.infer<typeof thread_marker>;

export const create_thread_request = z.object({
	quote: z.string().min(1),
	prefix: z.string(),
	suffix: z.string(),
	start: z.number().int().nonnegative(),
	end: z.number().int().nonnegative(),
	body: z.string().min(1),
	blocking: z.boolean().optional().default(false),
});
export type CreateThreadRequest = z.infer<typeof create_thread_request>;

export const reply_thread_request = z.object({ body: z.string().min(1) });
export type ReplyThreadRequest = z.infer<typeof reply_thread_request>;

export const toggle_blocking_request = z.object({ blocking: z.boolean() });
export type ToggleBlockingRequest = z.infer<typeof toggle_blocking_request>;

export const signoff_subject_kind = z.enum(SIGNOFF_SUBJECT_KINDS);
export const signoff_checkpoint = z.enum(SIGNOFF_CHECKPOINTS);

export const request_checkpoint_request = z.object({
	project_id: z.string(),
	subject_kind: signoff_subject_kind,
	subject_id: z.string(),
	checkpoint: signoff_checkpoint,
	// Explicit, not inferred (architecture-decisions) — the caller names the
	// downstream task ids this checkpoint's approval node blocks.
	blocks: z.array(z.string()).default([]),
});
export type RequestCheckpointRequest = z.infer<typeof request_checkpoint_request>;

export const decide_checkpoint_request = z.object({
	decision: z.union([z.literal("approved"), z.literal("changes_requested")]),
	reason: z.string().optional(),
});
export type DecideCheckpointRequest = z.infer<typeof decide_checkpoint_request>;

export const sdlc_stage = z.enum(SDLC_STAGES);

export const advance_stage_request = z.object({
	to: sdlc_stage,
	override: z.boolean().optional().default(false),
	reason: z.string().optional(),
});
export type AdvanceStageRequest = z.infer<typeof advance_stage_request>;

// Interface report (task A4.4) — the CLI normalizes declaration files
// locally (a pure transform, `@devpad/core`'s `normalize_declarations`) and
// submits the result; the server independently recomputes the
// additive-vs-breaking classification against its OWN stored previous
// content, so a client can't forge "this diff is additive".
export const push_interface_report_request = z.object({
	document_id: z.string().optional(),
	project_id: z.string(),
	task_id: z.string().nullable().optional(),
	title: z.string().min(1),
	normalized: z.string(),
});
export type PushInterfaceReportRequest = z.infer<typeof push_interface_report_request>;

export const INTERFACE_DIFF_CLASSES = ["additive", "breaking", "unchanged"] as const;
export type InterfaceDiffClass = (typeof INTERFACE_DIFF_CLASSES)[number];

// Reviews-pending aggregate (task A4.6) — one typed shape across all four
// human-attention sources, each carrying enough to deep-link + sort by age.
export const REVIEW_ITEM_KINDS = ["signoff", "annotation", "pipeline_gate", "scan_diff", "human_task"] as const;
export type ReviewItemKind = (typeof REVIEW_ITEM_KINDS)[number];

export const review_item = z.object({
	kind: z.enum(REVIEW_ITEM_KINDS),
	subject_id: z.string(),
	title: z.string(),
	project_id: z.string().nullable(),
	created_at: z.string(),
	path: z.string(),
	// devpad-inbox (AD-12) — only `human_task` items carry these; the other
	// producers omit them.
	instructions: z.string().nullable().optional(),
	/** Titles of the alive, open consumer tasks this item's `blocks` edges point at. */
	blocks: z.array(z.string()).optional(),
	/** `signoff` items only: the approval task the decision completes. */
	task_id: z.string().optional(),
});
export type ReviewItem = z.infer<typeof review_item>;

export const reviews_pending_response = z.object({ items: z.array(review_item) });
export type ReviewsPendingResponse = z.infer<typeof reviews_pending_response>;

// ---------------------------------------------------------------------------
// v2.4 hooks (task A3.2) — trigger/action shapes shared by the CRUD route,
// the registry service, and the dispatcher's hook-matching logic.
// ---------------------------------------------------------------------------

export const hook_selector = z.object({
	subject_kind: z.enum(TASK_KINDS).optional(),
	tag: z.string().optional(),
	ancestor_id: z.string().optional(),
});
export type HookSelector = z.infer<typeof hook_selector>;

export const hook_trigger = z.object({
	kinds: z.array(z.enum(TASK_EVENT_KINDS)).min(1),
	selector: hook_selector.default({}),
});
export type HookTrigger = z.infer<typeof hook_trigger>;

/** Write-side action union — callers submit a plaintext `secret`, never `secret_encrypted`. */
export const hook_action_input = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("webhook"), url: z.string().url(), secret: z.string().min(1).optional() }),
	z.object({
		kind: z.literal("vault"),
		scope: z.string().min(1),
		op: z.string().min(1),
		args: z.record(z.string(), z.unknown()).optional(),
	}),
	z.object({ kind: z.literal("pipeline"), package_id: z.string().min(1) }),
]);
export type HookActionInput = z.infer<typeof hook_action_input>;

/** Storage/dispatch-side action union — what's actually persisted in `hook.action`. */
export const hook_action_stored = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("webhook"), url: z.string().url(), secret_encrypted: z.string().optional() }),
	z.object({
		kind: z.literal("vault"),
		scope: z.string().min(1),
		op: z.string().min(1),
		args: z.record(z.string(), z.unknown()).optional(),
	}),
	z.object({ kind: z.literal("pipeline"), package_id: z.string().min(1) }),
]);
export type HookActionStored = z.infer<typeof hook_action_stored>;

/** Read-side action union — what routes return. `secret_encrypted` never leaves the registry. */
export const hook_action_public = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("webhook"), url: z.string().url(), has_secret: z.boolean() }),
	z.object({
		kind: z.literal("vault"),
		scope: z.string().min(1),
		op: z.string().min(1),
		args: z.record(z.string(), z.unknown()).optional(),
	}),
	z.object({ kind: z.literal("pipeline"), package_id: z.string().min(1) }),
]);
export type HookActionPublic = z.infer<typeof hook_action_public>;

export const upsert_hook = z.object({
	id: z.string().optional(),
	project_id: z.string(),
	enabled: z.boolean().default(true),
	trigger: hook_trigger,
	action: hook_action_input,
});
export type UpsertHook = z.infer<typeof upsert_hook>;

/** v2.4 (B3.4) — the settings panel's enable/disable toggle; deliberately NOT `upsert_hook` (see `registry.ts`'s `set_hook_enabled`). */
export const toggle_hook_enabled = z.object({ enabled: z.boolean() });
export type ToggleHookEnabled = z.infer<typeof toggle_hook_enabled>;

// v2.5 (canvas home, task P2.2) — whole-project graph read response.
// `createSelectSchema` derives the row shapes straight from the `task`/
// `task_link` Drizzle tables (single source of truth: the DB schema, not a
// hand-duplicated shape that could drift from it) rather than re-declaring
// every column by hand like `upsert_task_link` does for its narrower input.
//
// devpad inbox (AD-19, task 1.7) — every task row the graph read returns
// ALSO carries the mirror binding (`issue`) and the GitHub-owned lock
// (`locked_fields`); `issues_for` is the batched reader that fills them.

/** `task_issue.labels` — GitHub label names, as reported by the App webhook. */
export const issue_labels = z.array(z.string());
export type IssueLabels = z.infer<typeof issue_labels>;

// AD-16 vocabulary — notify by default; queue/auto opt-in (the tag wins at
// resolve time). Lives here (the wire schemas' dependency) so
// `task_issue_read.autonomy` and the file-upstream request share ONE enum;
// `schema/inbox/wire` re-exports it unchanged.
export const FILE_UPSTREAM_AUTONOMY = ["notify", "queue", "auto"] as const;
export type FileUpstreamAutonomy = (typeof FILE_UPSTREAM_AUTONOMY)[number];

export const task_issue_read = z.object({
	repo: z.string().min(1),
	number: z.number().int().positive(),
	url: z.string().min(1),
	state: z.enum(TASK_ISSUE_STATES),
	state_reason: z.string().nullable(),
	labels: issue_labels,
	comments: z.number().int().nonnegative(),
	author_login: z.string().nullable(),
	// Server-decided (AD-16): `author_association` is OWNER/MEMBER/COLLABORATOR,
	// or the author is the devpad App's own bot. Clients never recompute this.
	trusted_author: z.boolean(),
	// Server-decided (AD-25, phase 6): the autonomy ladder resolved from
	// GitHub labels plus USER-channel autonomy tags only. `"notify"` is the
	// fail-closed fallback — an agent can never escalate itself to `auto`.
	autonomy: z.enum(FILE_UPSTREAM_AUTONOMY).default("notify"),
	complete_on: z.enum(TASK_ISSUE_COMPLETE_ON),
	detached: z.boolean(),
});
export type TaskIssueRead = z.infer<typeof task_issue_read>;

export const task_ownership_meta = z.object({
	issue: task_issue_read.nullable(),
	locked_fields: z.array(z.enum(GITHUB_OWNED_TASK_FIELDS)),
});
export type TaskOwnershipMeta = z.infer<typeof task_ownership_meta>;

export const project_graph_task = createSelectSchema(task).extend({
	issue: task_issue_read.nullable(),
	locked_fields: z.array(z.enum(GITHUB_OWNED_TASK_FIELDS)),
});
export const project_graph_link = createSelectSchema(task_link);
export const project_graph_rollup_counts = z.object({
	direct_done: z.number().int(),
	direct_total: z.number().int(),
	subtree_done: z.number().int(),
	subtree_total: z.number().int(),
});

// devpad inbox (task 1.8, AD-19) — the cross-project blockers a project's
// tasks wait on: `blocks` edges whose SOURCE is a mirrored issue in another
// project (D4's "ui#23 · awaiting release" chip). `linked_at` is the link's
// `created_at` — the staleness basis, since the wire has no issue-updated
// time. Same-project blockers stay ordinary in-project links.
export const upstream_blocker = z.object({
	task_id: z.string().min(1),
	repo: z.string().min(1),
	number: z.number().int().positive(),
	url: z.string().min(1),
	state: z.enum(TASK_ISSUE_STATES),
	state_reason: z.string().nullable(),
	complete_on: z.enum(TASK_ISSUE_COMPLETE_ON),
	linked_at: z.string().min(1),
});
export type UpstreamBlocker = z.infer<typeof upstream_blocker>;

export const project_graph_response = z.object({
	tasks: z.array(project_graph_task),
	links: z.array(project_graph_link),
	rollups: z.record(z.string(), project_graph_rollup_counts),
	upstream: z.record(z.string(), z.array(upstream_blocker)),
});
export type ProjectGraphResponse = z.infer<typeof project_graph_response>;

// v2.5 (canvas home, task P3.1) — per-project view-state (pinned node
// positions). `project_view_pin` is intentionally narrow (just x/y) — this
// is presentation-only state, never a place task fields leak into.
export const project_view_pin = z.object({ x: z.number(), y: z.number() });
export const project_view_layout = z.object({ pins: z.record(z.string(), project_view_pin) });
export type ProjectViewLayoutInput = z.infer<typeof project_view_layout>;

// ---------------------------------------------------------------------------
// JSON-column contracts (verification-hardening 2.1) — every `mode: "json"`
// column in `database/schema.ts` anchors its TS type to one of these schemas
// via `.$type<z.infer<typeof X>>()`. Pipeline-table readers in core parse
// with these same schemas and surface `store_error` on mismatch, so a
// corrupted row is a typed error, never a silently-wrong value.
// ---------------------------------------------------------------------------

/** `action.data` — audit metadata written by the domain services. All fields optional: each action type writes its own subset. */
export const action_data = z.object({
	task_id: z.string().optional(),
	project_id: z.string().optional(),
	milestone_id: z.string().optional(),
	goal_id: z.string().optional(),
	title: z.string().optional(),
	name: z.string().nullish(),
	href: z.string().nullish(),
	message: z.string().nullish(),
	status: z.string().nullish(),
	from: z.string().nullish(),
	to: z.string().nullish(),
	override: z.boolean().optional(),
	reason: z.string().nullish(),
});
export type ActionData = z.infer<typeof action_data>;

// `tracker_result.data` / `todo_updates.data` — scanner output. Writers
// historically double-encoded these (passed a pre-`JSON.stringify`ed string
// into the drizzle json column), so rows written before that was fixed read
// back as a JSON string; the `*_stored` variants decode that legacy shape
// before validating. New writers store the array directly.
export const scan_diff_info = z.object({
	text: z.string(),
	line: z.number(),
	file: z.string(),
	// Optional: historical rows predate the context capture (the old hand-written UpdateData carried `context?`).
	context: z.array(z.string()).optional(),
});

export const scan_diff_result = z.object({
	id: z.string(),
	tag: z.string(),
	type: z.enum(["SAME", "MOVE", "UPDATE", "NEW", "DELETE"]),
	data: z.object({ old: scan_diff_info.nullable(), new: scan_diff_info.nullable() }),
	// v2.4 (task A5.4) — placement proposal for NEW items only; older rows omit the key entirely.
	proposal: scan_diff_proposal.nullable().optional(),
});
export type ScanDiffResult = z.infer<typeof scan_diff_result>;

export const scan_diff_results = z.array(scan_diff_result);

export const scan_parsed_task = z.object({
	id: z.string(),
	file: z.string(),
	line: z.number(),
	tag: z.string(),
	text: z.string(),
	context: z.array(z.string()),
});
export type ScanParsedTask = z.infer<typeof scan_parsed_task>;

export const scan_parsed_tasks = z.array(scan_parsed_task);

const decode_legacy_json_string = (value: unknown): unknown => {
	if (typeof value !== "string") return value;
	const decoded = try_catch(
		(): unknown => JSON.parse(value),
		(e: unknown) => e,
	);
	// Not JSON -- it wasn't double-encoded; keep the raw string.
	return decoded.ok ? decoded.value : value;
};

export const scan_diff_results_stored = z.preprocess(decode_legacy_json_string, scan_diff_results);
export const scan_parsed_tasks_stored = z.preprocess(decode_legacy_json_string, scan_parsed_tasks);

/** `codebase_tasks.context` — scanned source lines around the todo. */
export const scan_context = z.array(z.string());
/** Legacy double-encoded `codebase_tasks.context` rows (JSON string) decode before validating. */
export const scan_context_stored = z.preprocess(decode_legacy_json_string, scan_context.nullable());

/** `apply_log.response` — the idempotent-replay body stored verbatim (task A1.4). */
export const apply_op_result = z.object({
	op: z.enum(["create", "update", "reparent", "link", "unlink", "claim", "complete"]),
	id: z.string(),
});
export const apply_log_response = z.object({ idempotency_key: z.string(), results: z.array(apply_op_result) });
export type ApplyLogResponse = z.infer<typeof apply_log_response>;

/**
 * `pipeline_stage_event.payload` — genuinely heterogeneous per event kind
 * (internal payloads from `runs.ts`/`external-deploy.ts`, CI-reported
 * payloads stamped by `events.ts`'s `ingest_event`). No single discriminated
 * union can describe it at the column level, so the honest contract is an
 * object record; consumers needing specific fields (e.g. the run-detail
 * `gate_verdict` decision) Zod-parse their own slice.
 */
export const stage_event_payload = z.record(z.string(), z.unknown());
export type StageEventPayload = z.infer<typeof stage_event_payload>;

/** `pipeline_analysis_template.query_dsl` — free-form JSON, stored but never read back by any consumer yet. */
export const analysis_query_dsl = z.unknown();

/** `pipeline_analysis_template.threshold_dsl` — the multi-line threshold DSL string (see `analysis-domain.ts`). */
export const analysis_threshold_dsl = z.string();

/** `pipeline_package.script_name_overrides` — stage → script-name map. */
export const script_name_overrides = z.record(z.string(), z.string());
export type ScriptNameOverrides = z.infer<typeof script_name_overrides>;

/** `github_installation.permissions` — the installation's permission set (e.g. `{ issues: "write" }`), as reported by GitHub. */
export const installation_permissions = z.record(z.string(), z.string());
export type InstallationPermissions = z.infer<typeof installation_permissions>;

export type ResolvedRollout = z.infer<typeof resolved_rollout>;
export type ResolvedGates = z.infer<typeof resolved_gates>;
