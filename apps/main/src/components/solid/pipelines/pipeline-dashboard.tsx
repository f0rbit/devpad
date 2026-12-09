/**
 * @module components/solid/pipelines/PipelineDashboard
 *
 * Server-rendered dashboard for the pipeline tab (Phase 2.D.3). The Astro
 * page fetches `client.pipelines.dashboard.get({ project_id, window_ms })`
 * and passes the resulting snapshot down as props — this component is
 * stateless apart from the window selector, a link SegmentedControl so the
 * window deep-links via `?window_ms=`.
 *
 * Layout (ui-system audit §04): one joined Stat strip (run counts next to the
 * duration numbers), then verdict bars per gate type in tone `-fg` with
 * numeric labels, then a quiet pulse-not-connected line.
 *
 * Adversary checklist (per plan):
 *   - Null p50 / p95 render as "—" not "NaN" — see `format_duration`.
 *   - Empty-window state shows `<Empty>` — see `is_empty()`.
 *   - Pulse-null doesn't fail the latency numbers — D1-derived p50/p95 still
 *     render; pulse is best-effort metadata, not a precondition.
 *   - No `any` casts — props use the exact API client return type.
 */

import IslandBoundary from "@/components/solid/pipelines/island-boundary";
import { GATE_VERDICT } from "@devpad/core/ui";
import type { DashboardResponse } from "@devpad/schema/validation";
import { Empty, Section, SegmentedControl, Stat } from "@f0rbit/ui";
import Info from "lucide-solid/icons/info";
import { For, Show } from "solid-js";
import { format_duration } from "@/utils/time-utils";

// Pulse summary is a permissive Record because the upstream shape is
// pulse-versioned and we only render it as a thin enrichment ribbon — no
// strong typing required here. Treating it as `Record<string, unknown> | null`
// keeps the dashboard from breaking on pulse upgrades.
type PulseSummary = Record<string, unknown> | null;

export type PipelineDashboardData = DashboardResponse & { pulse: PulseSummary };

export type PipelineDashboardProps = {
	data: PipelineDashboardData;
	/** Project slug, for the window links. */
	project_id: string;
	window_ms: number;
};

const WINDOW_OPTIONS: ReadonlyArray<{ label: string; ms: number }> = [
	{ label: "1h", ms: 60 * 60 * 1000 },
	{ label: "24h", ms: 24 * 60 * 60 * 1000 },
	{ label: "7d", ms: 7 * 24 * 60 * 60 * 1000 },
];

const format_pct = (n: number | null): string => {
	if (n === null || !Number.isFinite(n)) return "—";
	return `${String(Math.round(n * 100))}%`;
};

const format_int = (n: number): string => n.toLocaleString();

const is_empty = (data: PipelineDashboardData): boolean => data.run_counts.total === 0;

// ─── Verdict bar ────────────────────────────────────────────────────

type Verdicts = DashboardResponse["verdict_counts"]["manual"];
type VerdictKey = keyof Verdicts;

// Segment order and tone come from core's GATE_VERDICT map (pass / fail / pending).
const SEGMENTS: ReadonlyArray<{ key: VerdictKey; tone: string; label: string }> = [
	{ key: "pass", tone: GATE_VERDICT.Pass.tone, label: GATE_VERDICT.Pass.label },
	{ key: "fail", tone: GATE_VERDICT.Fail.tone, label: GATE_VERDICT.Fail.label },
	{ key: "pending", tone: GATE_VERDICT.Pending.tone, label: GATE_VERDICT.Pending.label },
];

const verdict_total = (v: Verdicts): number => v.pass + v.fail + v.pending;

const VerdictRow = (props: { label: string; verdicts: Verdicts }) => {
	const total = () => verdict_total(props.verdicts);
	return (
		<div class="pipeline-verdict-row" data-testid={`verdict-${props.label}`}>
			<span class="text-sm text-muted">{props.label}</span>
			<div
				role="img"
				class="pipeline-verdict-track"
				aria-label={`${props.label}: ${String(props.verdicts.pass)} pass, ${String(props.verdicts.fail)} fail, ${String(props.verdicts.pending)} pending`}
			>
				<For each={SEGMENTS}>
					{(segment) => (
						<Show when={props.verdicts[segment.key] > 0}>
							<span
								class={`pipeline-verdict-seg pipeline-verdict-${segment.tone}`}
								style={{ "flex-grow": props.verdicts[segment.key] }}
								title={`${segment.label}: ${String(props.verdicts[segment.key])}`}
							/>
						</Show>
					)}
				</For>
			</div>
			<Show when={total() > 0} fallback={<span class="text-xs text-faint pipeline-verdict-count">no verdicts</span>}>
				<span class="text-xs text-faint font-mono pipeline-verdict-count">
					{`${String(props.verdicts.pass)} · ${String(props.verdicts.fail)} · ${String(props.verdicts.pending)}`}
				</span>
			</Show>
		</div>
	);
};

const VerdictLegend = () => (
	<span class="cluster text-xs text-faint">
		<For each={SEGMENTS}>
			{(segment) => (
				<span class="row row-sm">
					<span class={`pipeline-verdict-swatch pipeline-verdict-${segment.tone}`} aria-hidden="true" />
					{segment.label}
				</span>
			)}
		</For>
	</span>
);

// ─── Main component ─────────────────────────────────────────────────

export default function PipelineDashboard(props: PipelineDashboardProps) {
	return (
		<IslandBoundary component="PipelineDashboard">
			<PipelineDashboardContent {...props} />
		</IslandBoundary>
	);
}

function PipelineDashboardContent(props: PipelineDashboardProps) {
	const data = () => props.data;
	const counts = () => data().run_counts;
	const verdicts = () => data().verdict_counts;
	const window_href = (ms: number): string =>
		`/project/${props.project_id}/pipeline?tab=dashboard&window_ms=${String(ms)}`;
	// Slot JSX is built once and passed by reference (AGENTS.md, "Slot props read twice"): the
	// library reads `items` / `actions` more than once, and a getter would create the elements twice.
	const window_items = WINDOW_OPTIONS.map((opt) => ({
		value: opt.label,
		href: window_href(opt.ms),
		label: <span data-testid={`window-${opt.label}`}>{opt.label}</span>,
	}));
	const legend = <VerdictLegend />;
	const window_value = () => WINDOW_OPTIONS.find((opt) => opt.ms === props.window_ms)?.label ?? String(props.window_ms);
	const window_picker = (
		<SegmentedControl label="dashboard window" size="sm" value={window_value()} items={window_items} />
	);

	return (
		<div class="stack stack-lg" data-testid="pipeline-dashboard">
			<Section title="run activity" level={3} actions={window_picker}>
				<Show
					when={!is_empty(data())}
					fallback={
						<Empty
							size="sm"
							title="no runs in this window"
							description="No pipeline activity was recorded over this window. Start a run or widen the window."
						/>
					}
				>
					<div class="stat-strip">
						<Stat
							class="stat-strip-cell"
							data-testid="dashboard-run-total"
							data-run-total={counts().total}
							value={format_int(counts().total)}
							label="runs"
						/>
						<Stat
							class="stat-strip-cell"
							data-testid="dashboard-run-completed"
							data-run-completed={counts().completed}
							value={format_int(counts().completed)}
							label="completed"
						/>
						<Stat class="stat-strip-cell" value={format_int(counts().in_flight)} label="in flight" />
						<Stat class="stat-strip-cell" value={format_int(counts().failed)} label="failed" />
						<Stat class="stat-strip-cell" value={format_duration(data().latency_p50_ms)} label="p50 duration" />
						<Stat class="stat-strip-cell" value={format_duration(data().latency_p95_ms)} label="p95 duration" />
						<Stat class="stat-strip-cell" value={format_pct(data().rollback_rate)} label="rollback rate" />
						<Stat
							class="stat-strip-cell"
							value={format_duration(data().approval_turnaround_p50_ms)}
							label="approval p50"
						/>
					</div>
				</Show>
			</Section>

			<Show when={!is_empty(data())}>
				<Section title="gate verdicts" level={3} actions={legend}>
					<div class="stack stack-sm">
						<VerdictRow label="manual" verdicts={verdicts().manual} />
						<VerdictRow label="auto" verdicts={verdicts().auto} />
						<VerdictRow label="analysis" verdicts={verdicts().analysis} />
					</div>
				</Section>

				<Show when={data().pulse === null}>
					<p class="row row-sm text-xs text-subtle" data-testid="dashboard-pulse-offline">
						<Info size={14} aria-hidden="true" />
						<span>
							pulse not connected, so durations come from run timestamps only.{" "}
							<a href={`/project/${props.project_id}/pulse`}>set up pulse</a>
						</span>
					</p>
				</Show>
			</Show>
		</div>
	);
}
