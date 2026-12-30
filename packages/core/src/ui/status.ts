/**
 * @module ui/status
 *
 * The one status vocabulary (ui-system audit §05). Every domain status union
 * gets ONE exhaustive map here — the only place a status gets a colour.
 *
 * Tone carries meaning, never decoration:
 *   success = finished well · warning = a human needs to look ·
 *   error = broken or failed · info = the machine is working ·
 *   neutral = idle, decided or inert. Labels are lowercase.
 *
 * Each map is `satisfies Record<Union, StatusSpec>` with the union derived
 * from its source of truth, so adding a member upstream (e.g. a new
 * `RUN_STATUSES` value) fails typecheck until it gets an entry here.
 * Pure module: type-only imports, no Solid, no icons — `status-badge.tsx`
 * resolves `icon` names to lucide components.
 */
import type {
	DispatchStatus,
	DocumentStatus,
	HookDeliveryStatus,
	RunStatus,
	SignoffDecision,
	StageEventKind,
} from "@devpad/schema/database/schema";
import type { PullRequestPayload } from "@devpad/schema/media/timeline";
import type { Project, Task } from "@devpad/schema/types";
import type { BadgeVariant, TimelineTone } from "@f0rbit/ui";

export type StatusTone = "success" | "error" | "warning" | "info" | "neutral" | "accent";

/** Tone → library Badge variant. `neutral` is the library's default badge. */
export const BADGE_VARIANT = {
	success: "success",
	error: "error",
	warning: "warning",
	info: "info",
	neutral: "default",
	accent: "accent",
} as const satisfies Record<StatusTone, BadgeVariant>;

/** Tone → library Timeline tone. The timeline has no accent ring, so accent reads as info. */
export const TIMELINE_TONE = {
	success: "success",
	error: "error",
	warning: "warning",
	info: "info",
	neutral: "default",
	accent: "info",
} as const satisfies Record<StatusTone, TimelineTone>;

/** Lucide icon names (kebab-case, `lucide-solid/icons/<name>`), resolved by StatusBadge. */
export type StatusIcon =
	| "check"
	| "x"
	| "clock"
	| "loader-circle"
	| "triangle-alert"
	| "pause"
	| "rotate-ccw"
	| "ban"
	| "hourglass"
	| "circle-dashed"
	| "circle-dot"
	| "git-merge"
	| "git-pull-request"
	| "git-pull-request-closed"
	| "git-pull-request-draft"
	| "archive"
	| "rocket"
	| "hand"
	| "flag";

/** A chart-token hue that overrides the tone's colour (PR merged = `--chart-6`, owner-approved). */
export type StatusHue = "chart-6";

export type StatusSpec = {
	tone: StatusTone;
	label: string;
	icon?: StatusIcon;
	hue?: StatusHue;
};

export type TaskProgress = Task["progress"];
export type ProjectStatus = Project["status"];
export type PrState = PullRequestPayload["state"] | "draft";

/** `none` = no due date. Neutral, never red — callers usually omit the chip entirely. */
export const DUE_STATES = ["overdue", "due_soon", "future", "none"] as const;
export type DueState = (typeof DUE_STATES)[number];

/** Mirrors the evaluator's gate verdict (`services/pipelines/gates/evaluator.ts`). */
export const GATE_VERDICTS = ["Pass", "Fail", "Pending"] as const;
export type GateVerdict = (typeof GATE_VERDICTS)[number];

/** `pipeline_grant` row state: granted_by/granted_at (approved), auto_approved (auto), neither (pending). */
export const GRANT_STATES = ["pending", "approved", "denied", "auto"] as const;
export type GrantState = (typeof GRANT_STATES)[number];

/** Signoff decisions + document lifecycle + the two non-column states (undecided, replaced). */
export type SignoffState = SignoffDecision | DocumentStatus | "pending" | "superseded";

export const RUN_STATUS = {
	queued: { tone: "neutral", label: "queued", icon: "clock" },
	deploying: { tone: "info", label: "deploying", icon: "loader-circle" },
	unconfirmed: { tone: "warning", label: "unconfirmed", icon: "triangle-alert" },
	baking: { tone: "info", label: "baking", icon: "hourglass" },
	awaiting_approval: { tone: "warning", label: "awaiting approval", icon: "hand" },
	rolling_back: { tone: "info", label: "rolling back", icon: "rotate-ccw" },
	completed: { tone: "success", label: "completed", icon: "check" },
	rolled_back: { tone: "neutral", label: "rolled back", icon: "rotate-ccw" },
	failed: { tone: "error", label: "failed", icon: "x" },
	cancelled: { tone: "neutral", label: "cancelled", icon: "ban" },
	superseded: { tone: "neutral", label: "superseded", icon: "archive" },
} as const satisfies Record<RunStatus, StatusSpec>;

// Pure per-status facts live with the pipelines service (no UI dependency); re-exported here so the
// UI keeps ONE import site for the status vocabulary.
export { RUN_IN_FLIGHT, RUN_NEEDS_HUMAN, RUN_NEEDS_HUMAN_STATUSES } from "../services/pipelines/run-status";

/** Pipeline stage events (run-detail timeline). Machine progress is info; a request for a human is warning. */
export const STAGE_EVENT = {
	deploy_started: { tone: "info", label: "deploy started", icon: "rocket" },
	deploy_completed: { tone: "success", label: "deploy completed", icon: "check" },
	deploy_failed: { tone: "error", label: "deploy failed", icon: "x" },
	dispatch_requested: { tone: "info", label: "dispatch requested", icon: "rocket" },
	dispatch_failed: { tone: "error", label: "dispatch failed", icon: "x" },
	timed_out: { tone: "warning", label: "timed out", icon: "clock" },
	bake_started: { tone: "info", label: "bake started", icon: "hourglass" },
	bake_completed: { tone: "success", label: "bake completed", icon: "check" },
	gate_verdict: { tone: "neutral", label: "gate verdict", icon: "hand" },
	approval_requested: { tone: "warning", label: "approval requested", icon: "hand" },
	rollback_started: { tone: "info", label: "rollback started", icon: "rotate-ccw" },
	rollback_completed: { tone: "neutral", label: "rollback completed", icon: "rotate-ccw" },
	warning: { tone: "warning", label: "warning", icon: "triangle-alert" },
	error: { tone: "error", label: "error", icon: "x" },
	superseded: { tone: "neutral", label: "superseded", icon: "archive" },
} as const satisfies Record<StageEventKind, StatusSpec>;

/**
 * The spec for ONE stage event. Most kinds are fixed by `STAGE_EVENT`; a
 * `gate_verdict` is read from its payload (`type`: manual | auto | analysis,
 * `verdict`: Pass | Fail — older rows are lowercase) so the timeline says what
 * happened: a human approving or denying, or an automatic gate passing or
 * failing, in the matching tone. An unreadable payload keeps the generic spec.
 */
export const stage_event_spec = (kind: StageEventKind, payload: unknown): StatusSpec => {
	const generic = STAGE_EVENT[kind];
	if (kind !== "gate_verdict" || typeof payload !== "object" || payload === null) return generic;
	const verdict = "verdict" in payload && typeof payload.verdict === "string" ? payload.verdict.toLowerCase() : null;
	const gate_type = "type" in payload && typeof payload.type === "string" ? payload.type : null;
	if (verdict !== "pass" && verdict !== "fail") return generic;
	const manual = gate_type === "manual";
	if (verdict === "pass") {
		return { tone: "success", label: manual ? "approved" : `${gate_type ?? "auto"} gate passed`, icon: "check" };
	}
	return { tone: "error", label: manual ? "denied" : "gate failed", icon: "x" };
};

export const TASK_PROGRESS = {
	UNSTARTED: { tone: "neutral", label: "unstarted", icon: "circle-dashed" },
	IN_PROGRESS: { tone: "info", label: "in progress", icon: "circle-dot" },
	COMPLETED: { tone: "success", label: "completed", icon: "check" },
} as const satisfies Record<TaskProgress, StatusSpec>;

export const TASK_PRIORITY = {
	HIGH: { tone: "error", label: "high", icon: "flag" },
	MEDIUM: { tone: "warning", label: "medium", icon: "flag" },
	LOW: { tone: "neutral", label: "low", icon: "flag" },
} as const satisfies Record<Task["priority"], StatusSpec>;

export const DUE_STATE = {
	overdue: { tone: "error", label: "overdue", icon: "clock" },
	due_soon: { tone: "warning", label: "due soon", icon: "clock" },
	future: { tone: "neutral", label: "due", icon: "clock" },
	none: { tone: "neutral", label: "no due date" },
} as const satisfies Record<DueState, StatusSpec>;

export const GATE_VERDICT = {
	Pass: { tone: "success", label: "pass", icon: "check" },
	Fail: { tone: "error", label: "fail", icon: "x" },
	Pending: { tone: "warning", label: "pending", icon: "hand" },
} as const satisfies Record<GateVerdict, StatusSpec>;

export const DISPATCH_STATUS = {
	claimed: { tone: "neutral", label: "claimed", icon: "clock" },
	dispatched: { tone: "info", label: "dispatched", icon: "rocket" },
	failed: { tone: "error", label: "failed", icon: "x" },
} as const satisfies Record<DispatchStatus, StatusSpec>;

export const GRANT_STATE = {
	pending: { tone: "warning", label: "pending", icon: "hand" },
	approved: { tone: "success", label: "approved", icon: "check" },
	auto: { tone: "success", label: "auto-approved", icon: "check" },
	denied: { tone: "neutral", label: "denied", icon: "ban" },
} as const satisfies Record<GrantState, StatusSpec>;

export const SIGNOFF_STATE = {
	approved: { tone: "success", label: "approved", icon: "check" },
	auto: { tone: "success", label: "auto-approved", icon: "check" },
	changes_requested: { tone: "warning", label: "changes requested", icon: "triangle-alert" },
	pending: { tone: "warning", label: "awaiting review", icon: "hand" },
	in_review: { tone: "warning", label: "in review", icon: "hand" },
	draft: { tone: "neutral", label: "draft", icon: "circle-dashed" },
	superseded: { tone: "neutral", label: "superseded", icon: "archive" },
} as const satisfies Record<SignoffState, StatusSpec>;

export const PR_STATE = {
	open: { tone: "success", label: "open", icon: "git-pull-request" },
	draft: { tone: "neutral", label: "draft", icon: "git-pull-request-draft" },
	closed: { tone: "neutral", label: "closed", icon: "git-pull-request-closed" },
	merged: { tone: "accent", label: "merged", icon: "git-merge", hue: "chart-6" },
} as const satisfies Record<PrState, StatusSpec>;

export const PROJECT_STATUS = {
	DEVELOPMENT: { tone: "info", label: "development" },
	LIVE: { tone: "success", label: "live" },
	RELEASED: { tone: "success", label: "released" },
	FINISHED: { tone: "success", label: "finished" },
	PAUSED: { tone: "neutral", label: "paused", icon: "pause" },
	STOPPED: { tone: "neutral", label: "stopped" },
	ABANDONED: { tone: "neutral", label: "abandoned", icon: "archive" },
} as const satisfies Record<ProjectStatus, StatusSpec>;

export const HOOK_DELIVERY = {
	pending: { tone: "info", label: "pending", icon: "clock" },
	delivered: { tone: "success", label: "delivered", icon: "check" },
	failed_transient: { tone: "warning", label: "retrying", icon: "rotate-ccw" },
	failed_permanent: { tone: "error", label: "failed", icon: "x" },
} as const satisfies Record<HookDeliveryStatus, StatusSpec>;

/** Every status kind StatusBadge accepts, keyed to its value union. */
export type StatusKinds = {
	run: RunStatus;
	stage_event: StageEventKind;
	task: TaskProgress;
	priority: Task["priority"];
	due: DueState;
	gate: GateVerdict;
	dispatch: DispatchStatus;
	grant: GrantState;
	signoff: SignoffState;
	pr: PrState;
	project: ProjectStatus;
	hook_delivery: HookDeliveryStatus;
};

export type StatusKind = keyof StatusKinds;

export const STATUS_MAPS: { [K in StatusKind]: Record<StatusKinds[K], StatusSpec> } = {
	run: RUN_STATUS,
	stage_event: STAGE_EVENT,
	task: TASK_PROGRESS,
	priority: TASK_PRIORITY,
	due: DUE_STATE,
	gate: GATE_VERDICT,
	dispatch: DISPATCH_STATUS,
	grant: GRANT_STATE,
	signoff: SIGNOFF_STATE,
	pr: PR_STATE,
	project: PROJECT_STATUS,
	hook_delivery: HOOK_DELIVERY,
};

export const status_spec = <K extends StatusKind>(kind: K, value: StatusKinds[K]): StatusSpec =>
	STATUS_MAPS[kind][value];

const DUE_SOON_MS = 2 * 24 * 60 * 60 * 1000;

/** Due-date state at `now`: overdue once past, due soon within 2 days (audit §05). */
export const due_state_of = (due: string | Date | null | undefined, now: Date): DueState => {
	if (due === null || due === undefined || due === "") return "none";
	const at = (due instanceof Date ? due : new Date(due)).getTime();
	if (Number.isNaN(at)) return "none";
	const remaining = at - now.getTime();
	if (remaining < 0) return "overdue";
	return remaining <= DUE_SOON_MS ? "due_soon" : "future";
};

/** Grant row → state. `pipeline_grant` has no denied column yet, so a denied grant reads as pending. */
export const grant_state_of = (grant: { granted_at: string | null; auto_approved: boolean }): GrantState => {
	if (grant.auto_approved) return "auto";
	return grant.granted_at === null ? "pending" : "approved";
};
