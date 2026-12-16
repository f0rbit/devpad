import type { InferInsertModel, InferSelectModel } from "drizzle-orm";
import type { z } from "zod";
import type {
	ActionType,
	action,
	annotation_thread,
	api_keys,
	apply_log,
	codebase_tasks,
	document,
	github_webhook_event,
	goal,
	hook,
	hook_delivery,
	ignore_path,
	milestone,
	pipeline_analysis_template,
	pipeline_approval,
	pipeline_dispatch,
	pipeline_grant,
	pipeline_oidc_trust,
	pipeline_package,
	pipeline_run,
	pipeline_stage_event,
	project,
	session,
	signoff,
	tag,
	tag_config,
	task,
	task_event,
	task_issue,
	task_link,
	task_rollup,
	task_tag,
	todo_updates,
	tracker_result,
	user,
	github_installation,
	github_repo_sync,
	GithubOwnedTaskField,
} from "./database/schema.js";
import type {
	config_schema,
	insert_pipeline_stage_event,
	project_config,
	scan_diff_proposal,
	ScanDiffResult,
	save_config_request,
	TaskIssueRead,
	TaskOwnershipMeta,
	update_action,
	update_user,
	upsert_goal,
	upsert_milestone,
	upsert_pipeline_analysis_template,
	upsert_pipeline_approval,
	upsert_pipeline_dispatch,
	upsert_pipeline_grant,
	upsert_pipeline_oidc_trust,
	upsert_pipeline_package,
	upsert_pipeline_run,
	upsert_project,
	upsert_project_input,
	upsert_tag,
	upsert_task_link,
	upsert_todo,
} from "./validation.js";

export type {
	ApprovalDecision,
	CompletedVia,
	CompletionPolicy,
	DeployMode,
	DispatchStatus,
	DocumentKind,
	DocumentStatus,
	ForcedAtomicReason,
	HookDeliveryStatus,
	PipelineOidcProvider,
	RolloutShape,
	RunStatus,
	SdlcStage,
	SignoffCheckpoint,
	SignoffDecision,
	SignoffSubjectKind,
	StageEventKind,
	TaskEventActor,
	TaskEventDispatchStatus,
	TaskEventKind,
	TaskKind,
	TaskLinkKind,
	ThreadStatus,
} from "./database/schema.js";
export { GRAPH_CHILDREN_CAP, GRAPH_DEPTH_CAP } from "./database/schema.js";
export { GITHUB_OWNED_TASK_FIELDS, type GithubOwnedTaskField } from "./database/schema.js";

// Database table select types (inferred from Drizzle schema)
export type User = InferSelectModel<typeof user>;
export type Session = InferSelectModel<typeof session>;
export type ApiKey = InferSelectModel<typeof api_keys>;
export type Project = InferSelectModel<typeof project>;
export type Task = InferSelectModel<typeof task>;
export type Tag = InferSelectModel<typeof tag>;
export type Milestone = InferSelectModel<typeof milestone>;
export type Goal = InferSelectModel<typeof goal>;
export type TaskTag = InferSelectModel<typeof task_tag>;
export type Action = InferSelectModel<typeof action>;
export type CodebaseTask = InferSelectModel<typeof codebase_tasks>;
export type TodoUpdate = InferSelectModel<typeof todo_updates>;
export type TrackerResult = InferSelectModel<typeof tracker_result>;
export type TagConfig = InferSelectModel<typeof tag_config>;
export type IgnorePath = InferSelectModel<typeof ignore_path>;
export type TaskLink = InferSelectModel<typeof task_link>;
export type TaskRollup = InferSelectModel<typeof task_rollup>;
export type ApplyLog = InferSelectModel<typeof apply_log>;
export type TaskEvent = InferSelectModel<typeof task_event>;
export type Hook = InferSelectModel<typeof hook>;
export type HookDelivery = InferSelectModel<typeof hook_delivery>;
export type GithubWebhookEvent = InferSelectModel<typeof github_webhook_event>;
export type Document = InferSelectModel<typeof document>;
export type AnnotationThread = InferSelectModel<typeof annotation_thread>;
export type Signoff = InferSelectModel<typeof signoff>;

// Inbox (GitHub issue mirror)
export type GithubInstallation = InferSelectModel<typeof github_installation>;
export type TaskIssue = InferSelectModel<typeof task_issue>;
export type GithubRepoSync = InferSelectModel<typeof github_repo_sync>;

// Pipelines
export type PipelinePackage = InferSelectModel<typeof pipeline_package>;
export type PipelineRun = InferSelectModel<typeof pipeline_run>;
export type PipelineStageEvent = InferSelectModel<typeof pipeline_stage_event>;
export type PipelineGrant = InferSelectModel<typeof pipeline_grant>;
export type PipelineApproval = InferSelectModel<typeof pipeline_approval>;
export type PipelineAnalysisTemplate = InferSelectModel<typeof pipeline_analysis_template>;
export type PipelineOidcTrust = InferSelectModel<typeof pipeline_oidc_trust>;
export type PipelineDispatch = InferSelectModel<typeof pipeline_dispatch>;

// Insert models — what `db.insert(...).values(...)` accepts. Services build
// their insert objects against these so the compiler checks every field
// (the old `as never` casts silenced exactly that check).
export type InsertPipelinePackage = InferInsertModel<typeof pipeline_package>;
export type InsertPipelineRun = InferInsertModel<typeof pipeline_run>;
export type InsertPipelineAnalysisTemplate = InferInsertModel<typeof pipeline_analysis_template>;
export type InsertPipelineOidcTrust = InferInsertModel<typeof pipeline_oidc_trust>;

export type UpsertPipelinePackage = z.infer<typeof upsert_pipeline_package>;
export type UpsertPipelineRun = z.infer<typeof upsert_pipeline_run>;
export type InsertPipelineStageEvent = z.infer<typeof insert_pipeline_stage_event>;
export type UpsertPipelineGrant = z.infer<typeof upsert_pipeline_grant>;
export type UpsertPipelineApproval = z.infer<typeof upsert_pipeline_approval>;
export type UpsertPipelineAnalysisTemplate = z.infer<typeof upsert_pipeline_analysis_template>;
export type UpsertPipelineOidcTrust = z.infer<typeof upsert_pipeline_oidc_trust>;
export type UpsertPipelineDispatch = z.infer<typeof upsert_pipeline_dispatch>;

// Validation schema types (inferred from Zod schemas)
export type UpsertProject = z.infer<typeof upsert_project>;
export type UpsertProjectInput = z.infer<typeof upsert_project_input>;
export type UpsertTodo = z.infer<typeof upsert_todo>;
export type UpsertTag = z.infer<typeof upsert_tag>;
export type UpsertMilestone = z.infer<typeof upsert_milestone>;
export type UpsertGoal = z.infer<typeof upsert_goal>;
export type UpsertTaskLink = z.infer<typeof upsert_task_link>;
export type UpdateAction = z.infer<typeof update_action>;
export type ProjectConfig = z.infer<typeof project_config>;
export type SaveConfigRequest = z.infer<typeof save_config_request>;
export type ScanDiffProposal = z.infer<typeof scan_diff_proposal>;

// Utility/combination types for API responses and complex data structures
export type TaskWithDetails = {
	task: Task;
	codebase_tasks: CodebaseTask | null;
	tags: string[];
	// devpad inbox (AD-19, task 1.7) — the mirror binding (`issue`) and the
	// GitHub-owned lock (`locked_fields`) every task read carries. `issue`
	// is null when the task isn't mirrored; `locked_fields` is the constant
	// list while the mirror is attached and empty once detached (or absent).
	issue: TaskIssueRead | null;
	locked_fields: GithubOwnedTaskField[];
};

/**
 * A plain task row enriched with the ownership facts (AD-19) — the wire
 * shape of the task objects inside the graph read payloads (tree, near,
 * ready, `projects.graph`). `Task & meta` rather than the DB row alone so
 * the graph primitives' `Task[]` rows can be enriched in place.
 */
export type TaskRead = Task & TaskOwnershipMeta;

export type { TaskIssueRead, TaskOwnershipMeta } from "./validation.js";

export type ProjectWithTasks = {
	project: Project;
	tasks: TaskWithDetails[];
};

export type TagWithColor = {
	id: string;
	title: string;
	color: string | null;
	count?: number;
};

export type GetConfigResult = { config: ProjectConfig; scan_branch: string };

// Tag color constants (moved from validation.ts)
export const TAG_COLOURS = {
	red: { colour: "#F28B82", text: "#faeeef", border: "#F5A5A5" },
	green: { colour: "#CCFF90", text: "#2E7D32", border: "#A5D6A7" },
	blue: { colour: "#82B1FF", text: "#0D47A1", border: "#90CAF9" },
	yellow: { colour: "#FFF176", text: "#F57F17", border: "#FFF59D" },
	purple: { colour: "#E1BEE7", text: "#4A148C", border: "#CE93D8" },
	orange: { colour: "#FFCC80", text: "#E65100", border: "#FFB74D" },
	teal: { colour: "#80CBC4", text: "#004D40", border: "#4DB6AC" },
	pink: { colour: "#F8BBD9", text: "#880E4F", border: "#F48FB1" },
	gray: { colour: "#CFD8DC", text: "#37474F", border: "#B0BEC5" },
	cyan: { colour: "#84FFFF", text: "#006064", border: "#4DD0E1" },
	lime: { colour: "#ddf0bc", text: "#88b47f", border: "#becca5" },
} as const;

export type TagColor = keyof typeof TAG_COLOURS;

// Enhanced Tag type with color
type _FetchedTag = InferSelectModel<typeof tag>;
export type TagWithTypedColor = Omit<_FetchedTag, "color"> & { color: TagColor | null };

// Utility types
export type Nullable<T> = {
	[P in keyof T]: T[P] | null;
};

export type TaskView = "list" | "grid";
export type ScanStatus = "PENDING" | "ACCEPTED" | "REJECTED" | "IGNORED";

// History action type
export type HistoryAction = Omit<Action, "updated_at" | "owner_id" | "type"> & {
	type: ActionType | "SCAN";
};

// Update data type for project scanning — the honest DiffResult shape the
// scanner stores in `todo_updates.data` (old/new nullable; only NEW items
// carry a placement proposal), augmented with the matched task for the UI.
export type UpdateData = ScanDiffResult & {
	task?: TaskWithDetails;
};

export type UpdateUser = z.infer<typeof update_user>;
export type ConfigSchemaType = z.infer<typeof config_schema>;
