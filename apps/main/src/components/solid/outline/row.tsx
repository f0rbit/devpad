import { TASK_PROGRESS } from "@devpad/core/ui";
import type { TaskRead, UpstreamBlocker } from "@devpad/schema";
import { Avatar, Badge, type BadgeVariant, Tooltip } from "@f0rbit/ui";
import Layers from "lucide-solid/icons/layers";
import Link2 from "lucide-solid/icons/link-2";
import MilestoneIcon from "lucide-solid/icons/milestone";
import PenLine from "lucide-solid/icons/pen-line";
import RotateCcw from "lucide-solid/icons/rotate-ccw";
import Target from "lucide-solid/icons/target";
import Zap from "lucide-solid/icons/zap";
import { type Component, createEffect, createMemo, createSignal, For, Show } from "solid-js";
import { Dynamic } from "solid-js/web";
import { IssueChip, UpstreamChip } from "@/components/solid/issue-chip";
import { run_task } from "@/lib/run-task";
import { Ring } from "./ring";
import type { OutlineStore } from "./store";
import { hasChildren as computeHasChildren } from "./types";

type IconComponent = Component<{ size: number }>;
const KIND_ICON: Partial<Record<TaskRead["kind"], IconComponent>> = {
	phase: Layers,
	milestone: MilestoneIcon,
	goal: Target,
	approval: PenLine,
};

/** At most this many chips per row; one icon or avatar rides alongside them. */
const CHIP_BUDGET = 2;

type RowChip =
	| {
			kind: "plain";
			readonly key: string;
			readonly variant: BadgeVariant;
			readonly class: string;
			readonly title: string;
			readonly label: string;
			readonly linked?: boolean;
	  }
	| { kind: "issue"; readonly issue: NonNullable<TaskRead["issue"]> }
	| { kind: "upstream"; readonly blockers: UpstreamBlocker[] };

type OutlineRowProps = {
	task: TaskRead;
	store: OutlineStore;
	onZoom: (id: string) => void;
};

export function OutlineRow(props: OutlineRowProps) {
	const [draft, setDraft] = createSignal("");
	let cancelledRef = false;

	const task = () => props.task;
	const isChildful = () => computeHasChildren(task().id, props.store.tasks);
	const isSelected = () => props.store.selected() === task().id;
	const isRenaming = () => props.store.renamingId() === task().id;
	const isPending = () => props.store.pending().has(task().id);
	const isRippling = () => props.store.rippling().has(task().id);
	const Icon = () => KIND_ICON[task().kind];
	const edge = () => props.store.edgeSummary[task().id];
	const claimedBy = () => (task().progress === "COMPLETED" ? null : task().claimed_by);

	// Most load-bearing first; the budget drops the rest (the rail shows everything).
	// `high` leads so it survives the phone cap of one chip. The issue chip sits
	// before the edge chips (D1-B); an upstream wait replaces the local blocked
	// chip because `blocked_count` already includes the upstream blockers (D4-B).
	const chips = createMemo((): RowChip[] => {
		const summary = edge();
		const list: RowChip[] = [];
		if (task().priority === "HIGH") {
			list.push({
				kind: "plain",
				key: "high",
				variant: "warning",
				class: "outline-chip-hi",
				title: "high priority",
				label: "high",
			});
		}
		const issue = task().issue;
		if (issue) list.push({ kind: "issue", issue });
		const upstream = summary?.upstream ?? [];
		const blocked = summary?.blocked_count ?? 0;
		if (upstream.length > 0) list.push({ kind: "upstream", blockers: upstream });
		if (blocked > upstream.length) {
			list.push({
				kind: "plain",
				key: "blocked",
				variant: "error",
				class: "outline-chip-blocked",
				title: "blocked by other open tasks",
				label: String(blocked),
				linked: true,
			});
		} else if (upstream.length === 0 && summary?.ready) {
			list.push({
				kind: "plain",
				key: "ready",
				variant: "success",
				class: "outline-chip-ready",
				title: "ready to start",
				label: "ready",
			});
		}
		if (summary?.stale) {
			list.push({
				kind: "plain",
				key: "stale",
				variant: "warning",
				class: "outline-chip-stale",
				title: "an open child was added after this node auto-completed",
				label: "stale",
			});
		}
		if (task().completion_policy === "auto_children" && isChildful()) {
			list.push({
				kind: "plain",
				key: "auto",
				variant: "default",
				class: "outline-chip-auto",
				title: "completes when all its children are done",
				label: "auto",
			});
		}
		return list.slice(0, CHIP_BUDGET);
	});

	createEffect(() => {
		if (isRenaming()) setDraft(task().title);
	});

	const commitRename = () => {
		run_task(props.store.commitRename(task().id, draft()), { component: "outline-row", action: "rename" });
	};

	const onBulletClick = (e: MouseEvent) => {
		e.stopPropagation();
		if (isChildful()) {
			props.onZoom(task().id);
			return;
		}
		run_task(props.store.advance(task().id), { component: "outline-row", action: "advance" });
	};

	// Chip views are built with plain TS narrowing (the discriminated union
	// doesn't survive Solid's `<Show>` callback signature).
	const chipViews = createMemo(() =>
		chips().map((chip) => {
			if (chip.kind === "issue") {
				return <IssueChip issue={chip.issue} text={`#${String(chip.issue.number)}`} class="outline-chip" />;
			}
			if (chip.kind === "upstream") {
				return <UpstreamChip blockers={chip.blockers} now={new Date()} class="outline-chip" />;
			}
			return (
				<Badge variant={chip.variant} shape="square" size="sm" class={`outline-chip ${chip.class}`} title={chip.title}>
					<Show when={chip.linked}>
						<Link2 size={11} aria-hidden="true" />
					</Show>
					{chip.label}
				</Badge>
			);
		}),
	);

	return (
		<div
			class={`outline-row${isSelected() ? " outline-row-selected" : ""}${task().progress === "COMPLETED" ? " outline-row-done" : ""}`}
			data-task-id={task().id}
			onClick={() => props.store.select(task().id)}
		>
			<button
				type="button"
				class="outline-bullet"
				disabled={isPending()}
				title={
					isChildful()
						? "zoom into node (z)"
						: task().kind === "approval"
							? "approve (sign-off)"
							: "advance status (space)"
				}
				aria-label={
					isChildful()
						? `zoom into ${task().title}`
						: `${task().title} — ${TASK_PROGRESS[task().progress].label}, click to advance`
				}
				onClick={onBulletClick}
			>
				<Show
					when={isChildful()}
					fallback={
						task().kind === "approval" ? (
							<span class={`outline-approval${task().progress === "COMPLETED" ? " outline-approval-done" : ""}`}>
								<PenLine size={11} />
							</span>
						) : (
							<span
								class={`outline-dot${task().progress === "IN_PROGRESS" ? " outline-dot-doing" : task().progress === "COMPLETED" ? " outline-dot-done" : ""}`}
							/>
						)
					}
				>
					<Ring
						rollup={props.store.rollups[task().id]}
						size={18}
						auto={task().completion_policy === "auto_children"}
						rippling={isRippling()}
					/>
				</Show>
			</button>

			<Show when={Icon()}>
				{(icon) => (
					<span class="outline-kind">
						<Dynamic component={icon()} size={13} />
					</span>
				)}
			</Show>

			<Show
				when={!isRenaming()}
				fallback={
					<input
						class="outline-rename-input"
						value={draft()}
						autofocus
						onInput={(e) => setDraft(e.currentTarget.value)}
						onBlur={(e) => {
							// The input unmounts once renaming clears either way; browsers park
							// focus on <body> when a focused element is removed, silently
							// swallowing every subsequent keyboard shortcut until the user
							// clicks back in — restore it to the outline explicitly. Escape
							// already cancelled (and cleared `cancelled`) before this fires.
							const container = e.currentTarget.closest<HTMLElement>(".outline-container");
							if (!cancelledRef) commitRename();
							cancelledRef = false;
							container?.focus();
						}}
						onKeyDown={(e) => {
							e.stopPropagation();
							if (e.key === "Enter") e.currentTarget.blur();
							if (e.key === "Escape") {
								cancelledRef = true;
								props.store.cancelRename();
								e.currentTarget.blur();
							}
						}}
					/>
				}
			>
				<button type="button" class="outline-title" onDblClick={() => props.store.startRename(task().id)}>
					{task().title}
				</button>
			</Show>

			<span class="outline-chips">
				<For each={chipViews()}>{(view) => view}</For>
				<Show
					when={claimedBy()}
					fallback={
						<Show when={edge()?.hook}>
							<span class="outline-hook" title="a hook runs when this node completes">
								<Zap size={13} aria-label="hook" />
							</span>
						</Show>
					}
				>
					{(agent) => (
						<Tooltip content={`claimed by ${agent()}`}>
							<Avatar name={agent()} size="sm" class="outline-claim" />
						</Tooltip>
					)}
				</Show>
				<Show when={task().completed_via === "policy"}>
					<button
						type="button"
						class="outline-reopen"
						disabled={isPending()}
						title="reopen: this was completed by its policy, not by you"
						aria-label={`Reopen ${task().title}`}
						onClick={(e) => {
							e.stopPropagation();
							run_task(props.store.reopen(task().id), { component: "outline-row", action: "reopen" });
						}}
					>
						<RotateCcw size={11} /> reopen
					</button>
				</Show>
			</span>

			<Show when={isChildful()}>
				<span class="outline-rollup-label">
					{props.store.rollups[task().id]?.subtree_done ?? 0}/{props.store.rollups[task().id]?.subtree_total ?? 0}
				</span>
			</Show>
		</div>
	);
}
