import { type GateVerdict, StatusBadge } from "@devpad/core/ui";
import { getBrowserClient } from "@devpad/core/ui/client";
import type { PipelineRun, PipelineStageEvent } from "@devpad/schema";
import { Badge, Banner, Button, Card, FormField, Textarea } from "@f0rbit/ui";
import { createSignal, Show } from "solid-js";
import { run_task } from "@/lib/run-task";
import IslandBoundary, { report_island_error } from "@/components/solid/pipelines/island-boundary";
import {
	decision_for_transition,
	GATE_READ_ERROR,
	gate_for_stage,
	type GateDecision,
	read_gates,
	target_stage_of,
} from "@/utils/pipeline-plan";

type StageGateProps = {
	run: PipelineRun;
	/** When set (external deploy mode #155), approval dispatches a production deploy via this GitHub workflow. */
	external?: { repo: string; workflow: string } | null;
	/** The run's stage events (fetched by the page) — the source for an already-recorded gate decision. */
	events?: PipelineStageEvent[] | null;
	/** Signed-in user's id — renders as "you" in the decision line when they made the call. */
	viewer_id?: string | null;
};

/** Coarse relative time for the decision line (absolute ISO in the title attr). */
const format_relative = (iso: string): string => {
	const then = new Date(iso).getTime();
	if (Number.isNaN(then)) return iso;
	const diff_ms = Math.max(0, Date.now() - then);
	const seconds = Math.floor(diff_ms / 1000);
	if (seconds < 5) return "just now";
	if (seconds < 60) return `${String(seconds)}s ago`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${String(minutes)}m ago`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${String(hours)}h ago`;
	const days = Math.floor(hours / 24);
	if (days < 30) return `${String(days)}d ago`;
	return new Date(iso).toLocaleDateString();
};

/** A config-carried verdict string (historical wire shapes say approved/denied) → the core gate verdict. */
const verdict_of = (raw: string): GateVerdict => {
	const value = raw.toLowerCase();
	if (value === "approved" || value === "pass") return "Pass";
	if (value === "denied" || value === "fail") return "Fail";
	return "Pending";
};

const GATE_NOTE = {
	manual: "This stage needs a human approval before traffic moves.",
	auto: "This stage progresses automatically once the bake period completes.",
	analysis: "Automated analysis decides this stage's verdict.",
} as const;

const StageGateContent = (props: StageGateProps) => {
	const [loading, setLoading] = createSignal<"approve" | "deny" | null>(null);
	const [error, setError] = createSignal<string | null>(null);
	const [reason, setReason] = createSignal("");

	// `resolved_gates` is an already-parsed object on the wire (drizzle
	// `mode: "json"`). Never JSON.parse it — that throw, swallowed by a
	// silent catch, is why Approve/Deny never rendered for
	// `awaiting_approval` runs. A read failure is reported once and
	// rendered inline, never swallowed.
	const gates_read = read_gates(props.run.resolved_gates);
	if (!gates_read.ok) {
		report_island_error(
			{ component: "StageGate", run_id: props.run.id, package_id: props.run.package_id },
			new Error(`resolved_gates read failed: ${gates_read.reason}`),
		);
	}

	const gate_config = () => {
		if (!gates_read.ok || props.run.current_stage === null) return null;
		return gate_for_stage(gates_read.value, props.run.current_stage);
	};
	const gate_type = () => gate_config()?.gate.type ?? null;
	const gate_verdict = () => gate_config()?.gate.verdict ?? null;

	const target_stage_name = () => {
		const config = gate_config();
		return config ? target_stage_of(config.key) : null;
	};

	// The human decision recorded as a gate_verdict stage event (null on
	// old events / undecided gates). Passed from the page, which already
	// fetches events for the timeline.
	const recorded_decision = () => decision_for_transition(props.events ?? null, target_stage_name() ?? "");

	const decision_who = (decided_by: string | undefined): string | null => {
		if (decided_by === undefined) return null;
		return decided_by === props.viewer_id ? "you" : decided_by;
	};

	/** "by you · 5m ago — looks good" — each part omitted when absent (old events). */
	const decision_line = (d: GateDecision): string => {
		const who = decision_who(d.decided_by);
		const by = who !== null ? ` by ${who}` : "";
		const at = d.decided_at !== undefined ? `${by === "" ? "" : " ·"} ${format_relative(d.decided_at)}` : "";
		const why = d.reason !== undefined && d.reason !== "" ? ` — ${d.reason}` : "";
		return `${by}${at}${why}`.trim();
	};

	const show_actions = () =>
		props.run.status === "awaiting_approval" &&
		gate_type() === "manual" &&
		gate_verdict() === null &&
		gate_config() !== null &&
		recorded_decision() === null;

	const transition_label = () => {
		const key = gate_config()?.key ?? "";
		return key.replace("→", " → ");
	};

	const submit_decision = async (decision: "approved" | "denied") => {
		const stage_name = target_stage_name();
		if (!stage_name) {
			setError("Unable to determine target stage from gate key.");
			return;
		}

		setLoading(decision === "approved" ? "approve" : "deny");
		setError(null);

		const client = getBrowserClient();
		const trimmed_reason = reason().trim();
		const result = await client.pipelines.approve(props.run.id, {
			stage_name,
			decision,
			...(trimmed_reason ? { reason: trimmed_reason } : {}),
		});

		if (!result.ok) {
			setError(result.error.message);
			setLoading(null);
			return;
		}

		window.location.reload();
	};

	// Banner reads its children twice; element slots are built once and passed by reference
	// (AGENTS.md, "Slot props read twice").
	const external_note = (
		<>
			Approving dispatches a production deploy via this package's GitHub workflow (
			<code class="font-mono">
				{props.external?.repo} / {props.external?.workflow}
			</code>
			).
		</>
	);

	return (
		<div class="stack stack-sm">
			<Show when={!gates_read.ok}>
				<Banner tone="error" size="compact" data-testid="stage-gate-read-error">
					{GATE_READ_ERROR}
				</Banner>
			</Show>
			<Show when={gates_read.ok && gate_config() === null}>
				<p class="text-sm text-muted">no gate configured for this stage transition.</p>
			</Show>
			<Show when={gate_config()}>
				<Card class="run-gate-card" data-attention={show_actions() ? "true" : undefined}>
					<div class="stack stack-sm">
						<div class="row row-between">
							<span class="run-gate-title">
								{gate_type()} gate · {transition_label()}
							</span>
							<Badge shape="square">{gate_type()}</Badge>
						</div>

						<Show when={gate_type()}>{(type) => <p class="text-sm text-muted">{GATE_NOTE[type()]}</p>}</Show>

						<Show when={gate_verdict()}>
							{(raw) => (
								<div class="row row-sm">
									<span class="text-sm text-faint">verdict</span>
									<StatusBadge kind="gate" value={verdict_of(raw())} />
								</div>
							)}
						</Show>

						<Show when={gate_type() === "manual" && recorded_decision()} keyed>
							{(d) => (
								<div
									class="row row-sm run-gate-decision"
									data-testid={d.verdict === "Pass" ? "stage-gate-decision-pass" : "stage-gate-decision-fail"}
								>
									<StatusBadge kind="gate" value={d.verdict} label={d.verdict === "Pass" ? "approved" : "denied"} />
									<span class="text-xs text-muted">{decision_line(d)}</span>
								</div>
							)}
						</Show>

						<Show when={props.external && show_actions()}>
							<Banner tone="warning" size="compact" data-testid="stage-gate-external-note">
								{external_note}
							</Banner>
						</Show>

						<Show when={show_actions()}>
							<div class="stack stack-sm" data-testid="stage-gate-actions">
								<FormField label="reason" description="optional, recorded with your decision" id="stage-gate-reason">
									<Textarea
										id="stage-gate-reason"
										value={reason()}
										onInput={(e) => setReason(e.currentTarget.value)}
										placeholder="why are you approving or denying this stage?"
										rows={2}
										disabled={loading() !== null}
										data-testid="stage-gate-reason"
									/>
								</FormField>
								<Show when={error()}>
									<Banner tone="error" size="compact" data-testid="stage-gate-error">
										{error()}
									</Banner>
								</Show>
								<div class="row row-end run-gate-actions">
									<Button
										variant="secondary"
										tone="error"
										disabled={loading() !== null}
										loading={loading() === "deny"}
										onClick={() => {
											run_task(submit_decision("denied"), { component: "stage-gate", action: "deny" });
										}}
										data-testid="stage-gate-deny"
									>
										deny
									</Button>
									<Button
										variant="primary"
										disabled={loading() !== null}
										loading={loading() === "approve"}
										onClick={() => {
											run_task(submit_decision("approved"), { component: "stage-gate", action: "approve" });
										}}
										data-testid="stage-gate-approve"
									>
										approve
									</Button>
								</div>
							</div>
						</Show>
					</div>
				</Card>
			</Show>
		</div>
	);
};

export default function StageGate(props: StageGateProps) {
	return (
		<IslandBoundary component="StageGate" run_id={props.run.id} package_id={props.run.package_id}>
			<StageGateContent {...props} />
		</IslandBoundary>
	);
}
