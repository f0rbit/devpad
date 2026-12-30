import { DUE_STATE, due_state_of, StatusBadge, TASK_PROGRESS } from "@devpad/core/ui";
import type { TaskIssueRead, Task, SdlcStage, UpstreamBlocker } from "@devpad/schema";
import { Badge, MiniChart, ProgressRing } from "@f0rbit/ui";
import Bot from "lucide-solid/icons/bot";
import FileText from "lucide-solid/icons/file-text";
import Link2 from "lucide-solid/icons/link-2";
import Lock from "lucide-solid/icons/lock";
import Milestone from "lucide-solid/icons/milestone";
import Pin from "lucide-solid/icons/pin";
import Target from "lucide-solid/icons/target";
import Watch from "lucide-solid/icons/watch";
import Zap from "lucide-solid/icons/zap";
import { For, type JSX, Show } from "solid-js";
import GithubIcon from "@/components/solid/github-icon";
import { ClineLink, IssueChip, IssueGlyphIcon, UpstreamChip } from "@/components/solid/issue-chip";
import { issue_state_text, short_ref, upstream_view } from "@/utils/github-issue";
import type { CameraLevel } from "./camera";
import { type Chip, chip_rows, shows_kind } from "./card";
import { type ClipShape, FOLD_KINDS, node_size_for } from "./layout";
import type { NodeProjection } from "./projections";

/** The released-mode upstream variant: its meta is just this label (it implies "closed", and the card has no room for the full line). */
const AWAITING_RELEASE = "awaiting release";

export type CanvasNodeProps = {
	readonly task: Task;
	readonly x: number;
	readonly y: number;
	/** The height the layout reserved; the card draws exactly this at every LOD. */
	readonly height: number;
	/** Sits in the free grid: no kind line unless the kind says something (milestone, goal, staged). */
	readonly unlinked: boolean;
	readonly level: CameraLevel;
	readonly selected: boolean;
	/** Culled-out nodes stay mounted (tldraw-style — no mount/unmount churn per
	 * frame) and are hidden with `display:none` instead. */
	readonly visible: boolean;
	readonly pinned: boolean;
	/** Agent-created (`created_by === "api"`) AND unpinned — got the default beside-parent placement. */
	readonly programmatic: boolean;
	/** Derived client-side from the already-loaded graph `links` (no fetch) — see `canvas-surface.tsx`'s `edge_chips_for`. */
	readonly blocked: boolean;
	readonly ready: boolean;
	/** Map tier only: whether the pill carries its title (see `map_pills_labelled`). */
	readonly labelled: boolean;
	/** Edges touching this node in the loaded graph (hierarchy excluded) — shown in the detail panel. */
	readonly connections: number;
	/** True for one render pass right after an agent-created node first enters view — drives the `.canvas-node-cue` flash. */
	readonly showPlacementCue: boolean;
	/** Lazily fetched only for visible node/detail-LOD nodes (see `projections.ts`) — null until loaded, undefined if never requested. */
	readonly projection: NodeProjection | null | undefined;
	/** D1-B — the task's mirror binding (`project_graph_task.issue`); null when unmirrored. */
	readonly issue: TaskIssueRead | null;
	/** D4-B — this task's cross-project upstream blockers (`project_graph_response.upstream[task.id]`). */
	readonly upstream: UpstreamBlocker[];
	/** The project's mapped repo owner — shortens same-owner refs in the chips and clines (D1-B/D4-B). */
	readonly repoOwner: string | null;
	readonly onSelect: (id: string) => void;
	readonly onPointerDownNode: (id: string, event: PointerEvent) => void;
};

const STATUS_CLASS: Record<Task["progress"], string> = {
	UNSTARTED: "canvas-node-unstarted",
	IN_PROGRESS: "canvas-node-doing",
	COMPLETED: "canvas-node-done",
};

const STAGE_LABEL: Record<SdlcStage, string> = {
	ideate: "ideate",
	plan: "plan",
	build: "build",
	review: "review",
	deploy: "deploy",
	live: "live",
};

const PROGRESS_FRACTION: Record<Task["progress"], number> = { UNSTARTED: 0, IN_PROGRESS: 0.5, COMPLETED: 1 };

/**
 * Map-tier pill geometry, in SCREEN px: the pill is counter-scaled by
 * `1 / --canvas-scale` (`.canvas-node-pill` in main.css), so these are the
 * sizes it really has on screen. Its max width follows the room between
 * horizontal neighbours (at least the 240px box plus the gap), so pills side by
 * side never run into each other. Keep in sync with
 * `.canvas-node-pill`'s `height`/`padding`/`font-size`/`max-width`.
 */
const PILL_HEIGHT_PX = 24;
const PILL_CHROME_PX = 34;
const PILL_CHAR_PX = 6.4;
const PILL_MAX_PX = 220;
/** Neighbouring grid cards are this far apart (card width + gap), less a little air. */
const PILL_ROOM_WORLD = 256;
const PILL_ROOM_AIR_PX = 8;
/** A dot-only pill is at most the node's own box width on screen, and never under this. */
const PILL_BOX_WORLD = 240;
const PILL_DOT_MIN_PX = 8;
/** A label narrower than this is a stub of a title: the pill drops to its status dot instead. */
const PILL_LABEL_MIN_PX = 140;

/** Below this scale even neighbouring landmarks would run into each other. */
const LANDMARK_LABEL_MIN_SCALE = 0.36;

export type PillTier = "all" | "landmarks" | "none";

/** Which map pills have room for their titles at this camera scale (the selected pill always does). */
export const pill_tier = (canvas_scale: number): PillTier => {
	if (PILL_ROOM_WORLD * canvas_scale - PILL_ROOM_AIR_PX >= PILL_LABEL_MIN_PX) return "all";
	return canvas_scale >= LANDMARK_LABEL_MIN_SCALE ? "landmarks" : "none";
};

/** Structural kinds keep their title at map whatever the density: the map is the overview tier, and these are its landmarks. */
const MAP_LANDMARK_KINDS: ReadonlySet<Task["kind"]> = new Set(["milestone", "goal", "phase"]);
const is_map_landmark = (task: Task): boolean => MAP_LANDMARK_KINDS.has(task.kind);

/** Whether one map pill shows its title: the selected pill always does, landmarks further out than leaves. */
export const map_pill_labelled = (task: Task, tier: PillTier, selected: boolean): boolean =>
	tier === "all" || selected || (tier === "landmarks" && is_map_landmark(task));

/** The map pill's on-screen box as a WORLD-space clip shape, so edges end on the pill's border. */
export function map_pill_shape(task: Task, canvas_scale: number, labelled: boolean): ClipShape {
	const scale = Math.max(canvas_scale, 1e-6);
	const max_px = Math.min(PILL_MAX_PX, Math.max(PILL_LABEL_MIN_PX, PILL_ROOM_WORLD * scale - PILL_ROOM_AIR_PX));
	if (!labelled) {
		const dot_px = Math.min(PILL_HEIGHT_PX, Math.max(PILL_DOT_MIN_PX, PILL_BOX_WORLD * scale));
		return { kind: "box", width: dot_px / scale, height: dot_px / scale };
	}
	const width_px = Math.min(max_px, PILL_CHROME_PX + task.title.length * PILL_CHAR_PX);
	return { kind: "box", width: width_px / scale, height: PILL_HEIGHT_PX / scale };
}

/**
 * Node card. LOD tiers: `map` is a labelled pill with a status dot,
 * `neighborhood` (shown as "area") is the title and ring, `node`/`detail` add
 * a chip row (status plus at most one edge chip, and quiet icons). `detail`
 * shows a detail panel for the selected node. Projection data (waiting/docs/
 * pulse) comes from the lazily batched `projection` prop, never per node.
 */
export default function CanvasNode(props: CanvasNodeProps) {
	const is_map = () => props.level === "map";
	const show_detail_panel = () => props.level === "detail" && props.selected;
	const is_fold = () => FOLD_KINDS.has(props.task.kind);
	const show_body = () => props.level === "node" || props.level === "detail";
	const size = () => node_size_for(props.task.kind);
	const progress = () => props.task.progress;
	const due = () => {
		const end = props.task.end_time;
		if (!end || progress() === "COMPLETED") return null;
		const date = new Date(end).toLocaleDateString(undefined, { day: "numeric", month: "short" });
		return { state: due_state_of(end, now), date };
	};
	const kind_line = () => {
		const stage = props.task.stage;
		return stage ? `${props.task.kind} · ${STAGE_LABEL[stage]}` : props.task.kind;
	};
	// Mount-time clock — the upstream wait's day count is per session, not live-ticking.
	const now = new Date();
	const owner = () => props.repoOwner ?? null;
	const issue = () => props.issue;
	const upstream_views = () =>
		props.upstream.map((b) => upstream_view(b, now, owner())).toSorted((a, b) => b.days - a.days);

	const rows = () =>
		chip_rows(
			{ ...props.task, issue: props.issue },
			{
				facts: { blocked: props.blocked, ready: props.ready, actionable: false },
				waits_upstream: props.upstream.length > 0,
			},
		);
	const waits_in_place_of_priority = () => !props.blocked && !props.ready && (props.projection?.waiting ?? false);
	const CHIPS: Record<Chip, () => JSX.Element> = {
		status: () => <StatusBadge kind="task" value={progress()} size="sm" data-testid="canvas-chip-status" />,
		priority: () => (
			<Show
				when={waits_in_place_of_priority()}
				fallback={
					<StatusBadge kind="priority" value={props.task.priority} size="sm" data-testid="canvas-chip-priority" />
				}
			>
				<EdgeChip blocked={false} ready={false} waiting />
			</Show>
		),
		edge: () => <EdgeChip blocked={props.blocked} ready={props.ready} waiting={props.projection?.waiting ?? false} />,
		due: () => (
			<Show when={due()}>
				{(d) => (
					<StatusBadge
						kind="due"
						value={d().state}
						label={`${DUE_STATE[d().state].label} ${d().date}`}
						size="sm"
						data-testid="canvas-chip-due"
					/>
				)}
			</Show>
		),
		issue: () => <Show when={issue()}>{(i) => <IssueChip issue={i()} text={`#${String(i().number)}`} />}</Show>,
		upstream: () => <UpstreamChip blockers={props.upstream} now={now} contextOwner={owner()} />,
		icons: () => (
			<span class="canvas-node-icons">
				<Show when={props.projection?.docsStatus}>
					{(status) => (
						<span class="canvas-node-icon" title={`doc ${status()}`} data-testid="canvas-chip-docs">
							<FileText size={13} aria-label={`doc ${status()}`} />
						</span>
					)}
				</Show>
				<Show when={props.pinned}>
					<span class="canvas-node-icon" title="pinned" data-testid="canvas-chip-pin">
						<Pin size={13} aria-label="pinned" />
					</span>
				</Show>
				<Show when={props.programmatic}>
					<span class="canvas-node-icon" title="placed by an agent" data-testid="canvas-chip-agent">
						<Bot size={13} aria-label="agent-created" />
					</span>
				</Show>
			</span>
		),
	};

	return (
		<>
			<article
				class={`canvas-node ${STATUS_CLASS[progress()]}${props.selected ? " canvas-node-selected" : ""}${is_fold() ? " canvas-node-fold" : ""}`}
				classList={{
					"canvas-node-detail": show_detail_panel(),
					"canvas-node-pinned": props.pinned,
					"canvas-node-programmatic": props.programmatic,
					"canvas-node-cue": props.showPlacementCue,
				}}
				data-canvas-node
				data-testid="canvas-node"
				data-task-id={props.task.id}
				data-lod={props.level}
				data-pinned={props.pinned ? "true" : "false"}
				data-programmatic={props.programmatic ? "true" : "false"}
				style={{
					left: `${String(props.x)}px`,
					top: `${String(props.y)}px`,
					width: `${String(size().width)}px`,
					height: `${String(props.height)}px`,
					display: props.visible ? undefined : "none",
				}}
				tabIndex={0}
				aria-label={`${props.task.title}, ${TASK_PROGRESS[progress()].label}`}
				onClick={(e) => {
					e.stopPropagation();
					props.onSelect(props.task.id);
				}}
				onKeyDown={(e) => {
					if (e.key === "Enter") props.onSelect(props.task.id);
				}}
				onPointerDown={(e) => {
					props.onPointerDownNode(props.task.id, e);
				}}
			>
				<Show
					when={!is_map()}
					fallback={
						<span class="canvas-node-pill" title={props.task.title} data-labelled={String(props.labelled)}>
							<span class={`canvas-pill-dot canvas-pill-dot-${TASK_PROGRESS[progress()].tone}`} aria-hidden="true" />
							<span class="canvas-pill-label">{props.task.title}</span>
						</span>
					}
				>
					<div class="canvas-node-head">
						<div class="canvas-node-text">
							<h3 class="canvas-node-title">{props.task.title}</h3>
							<Show when={shows_kind(props.task, props.unlinked)}>
								<div class="canvas-node-kind">
									<KindGlyph kind={props.task.kind} />
									{kind_line()}
								</div>
							</Show>
						</div>
						<ProgressRing
							class="canvas-ring"
							value={PROGRESS_FRACTION[progress()]}
							size={props.level === "neighborhood" ? 26 : 22}
							tone={progress() === "COMPLETED" ? "success" : "accent"}
							label={TASK_PROGRESS[progress()].label}
						/>
					</div>
				</Show>
				<Show when={show_body()}>
					<div class="canvas-node-body">
						<div class="canvas-node-chips" data-testid="canvas-node-chips">
							<For each={rows()}>
								{(row) => (
									<div class="canvas-chip-row">
										<For each={row}>{(chip) => CHIPS[chip]()}</For>
									</div>
								)}
							</For>
						</div>
						<Show when={issue()}>
							{(i) => (
								<div
									class="canvas-cline"
									data-testid="canvas-issue-line"
									title={`${i().repo}#${String(i().number)} · ${issue_state_text(i())} · ${String(i().comments)} comments`}
								>
									<span class="canvas-cline-glyph" title="github issue">
										<GithubIcon size={12} aria-hidden="true" />
									</span>
									<span class="canvas-cline-ref">
										<span class="canvas-cline-mono">{short_ref(i().repo, i().number, owner())}</span>
									</span>
									<span class="canvas-cline-meta">
										{` · ${issue_state_text(i())} · ${String(i().comments)} comments`}
									</span>
									<ClineLink href={i().url} label={`open ${i().repo}#${String(i().number)} on github`} />
								</div>
							)}
						</Show>
						<Show when={upstream_views()[0]}>
							{(view) => (
								<div
									class="canvas-cline"
									data-testid="canvas-upstream-line"
									title={`waiting on ${view().full_ref} · ${view().state_text}${view().label ? ` · ${view().label}` : ""}`}
								>
									<IssueGlyphIcon glyph={view().glyph} />
									<span class="canvas-cline-ref">
										{view().label === AWAITING_RELEASE ? "" : "waiting on "}
										<span class="canvas-cline-mono">{view().ref}</span>
									</span>
									<span class="canvas-cline-meta">
										{view().label === AWAITING_RELEASE
											? ` · ${AWAITING_RELEASE}`
											: ` · ${view().state_text}${view().label ? ` · ${view().label}` : ""}`}
									</span>
									<ClineLink href={view().url} label={`open ${view().full_ref} on github`} />
								</div>
							)}
						</Show>
					</div>
				</Show>
			</article>
			<Show when={show_detail_panel()}>
				<div
					class="canvas-node-detail-overlay"
					data-testid="canvas-node-detail-panel"
					style={{
						left: `${String(props.x - size().width / 2)}px`,
						top: `${String(props.y + props.height / 2 + 12)}px`,
						width: `${String(size().width)}px`,
						display: props.visible ? undefined : "none",
					}}
				>
					<DetailPanel {...props} />
				</div>
			</Show>
		</>
	);
}

/** One edge-derived chip, by priority: blocked, then waiting on you, then ready. */
function EdgeChip(props: { blocked: boolean; ready: boolean; waiting: boolean }) {
	return (
		<Show
			when={props.blocked}
			fallback={
				<Show
					when={props.waiting}
					fallback={
						<Show when={props.ready}>
							<Badge variant="success" shape="square" size="sm" data-testid="canvas-chip-ready">
								<Zap size={11} aria-hidden="true" />
								ready
							</Badge>
						</Show>
					}
				>
					<Badge variant="warning" shape="square" size="sm" data-testid="canvas-chip-waiting">
						<Watch size={11} aria-hidden="true" />
						waiting on you
					</Badge>
				</Show>
			}
		>
			<Badge variant="error" shape="square" size="sm" data-testid="canvas-chip-blocked">
				<Lock size={11} aria-hidden="true" />
				blocked
			</Badge>
		</Show>
	);
}

/** The selected node's facts at `detail`: status, due date, priority, connections, and projections. */
function DetailPanel(props: CanvasNodeProps) {
	const due = () => {
		const end = props.task.end_time;
		if (!end) return null;
		const state = due_state_of(end, new Date());
		const date = new Date(end).toLocaleDateString(undefined, { day: "numeric", month: "short" });
		return { state, label: `${DUE_STATE[state].label} ${date}` };
	};
	const spark = () => props.projection?.pulseSpark ?? [];

	return (
		<div class="stack stack-sm">
			<div class="canvas-detail-facts">
				<Show when={due()}>{(d) => <StatusBadge kind="due" value={d().state} label={d().label} size="sm" />}</Show>
				<Show when={props.task.priority === "HIGH"}>
					<Badge variant="warning" shape="square" size="sm">
						high
					</Badge>
				</Show>
				<Show when={props.projection?.docsStatus}>
					{(status) => (
						<Badge variant="info" shape="square" size="sm">
							<FileText size={11} aria-hidden="true" />
							{status()}
						</Badge>
					)}
				</Show>
			</div>
			<p class="canvas-detail-meta">
				<Link2 size={12} aria-hidden="true" />
				{props.connections === 1 ? "1 connection" : `${String(props.connections)} connections`}
				<Show when={props.pinned}> · pinned</Show>
				<Show when={props.programmatic}> · placed by an agent</Show>
			</p>
			<Show when={spark().length > 1}>
				<div data-testid="canvas-node-sparkline">
					<MiniChart
						size="inline"
						ariaLabel="pageviews, 7 days"
						formatX={(index) => `day ${String(index + 1)}`}
						series={[{ id: "pageviews", label: "pageviews", points: spark().map((y, x) => ({ x, y })) }]}
					/>
				</div>
			</Show>
			<Show when={props.task.description}>{(text) => <p class="canvas-node-detail-desc">{text()}</p>}</Show>
		</div>
	);
}

function KindGlyph(props: { kind: Task["kind"] }) {
	return (
		<>
			<Show when={props.kind === "milestone"}>
				<Milestone class="canvas-kind-glyph" size={11} aria-hidden="true" />
			</Show>
			<Show when={props.kind === "goal"}>
				<Target class="canvas-kind-glyph" size={11} aria-hidden="true" />
			</Show>
		</>
	);
}
