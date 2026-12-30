import IslandBoundary from "@/components/solid/pipelines/island-boundary";
import { getBrowserClient } from "@devpad/core/ui/client";
import type { TaskRead } from "@devpad/api";
import { Button, Empty, Input, Kbd, Tree } from "@f0rbit/ui";
import Plus from "lucide-solid/icons/plus";
import { createSignal, For, lazy, onCleanup, onMount, Show, Suspense } from "solid-js";
import { track } from "@/lib/pulse";
import { run_task } from "@/lib/run-task";
import { warn_before_unload } from "@/lib/unload-warning";
import { loadOutline } from "@/utils/outline-data";
import { project_list_href } from "@/utils/project-view";
import { Rail } from "./rail";
import { OutlineRow } from "./row";
import { createOutlineStore, type OutlineViewData } from "./store";
import { hasChildren, isCompactSummary, isMoreSummary, type OutlineTreeNode } from "./types";
import { ZoomHeader } from "./zoom";

// Lazy — dagre (graph-lens's layout engine) never lands in the initial page
// bundle; the chunk is fetched only the first time a lens actually opens.
const GraphLens = lazy(() => import("../lenses/graph-lens"));
const MilestoneLens = lazy(() => import("../lenses/milestone-lens"));

export type OutlineProps = {
	project: { id: string; name: string; repoOwner: string | null };
	ownerId: string;
	initial: OutlineViewData;
};

function CompactRow(props: { count: number; onOpen: () => void; selected: boolean }) {
	return (
		<button
			type="button"
			class={`outline-compact-row${props.selected ? " outline-row-selected" : ""}`}
			onClick={props.onOpen}
		>
			<span class="outline-dot outline-dot-done" />
			<span>{props.count} done · compacted</span>
			<span class="outline-compact-line" />
			<span>expand</span>
		</button>
	);
}

function MoreRow(props: { remaining: number; onOpen: () => void; selected: boolean }) {
	return (
		<button
			type="button"
			class={`outline-compact-row${props.selected ? " outline-row-selected" : ""}`}
			onClick={props.onOpen}
		>
			<span class="outline-compact-line" />
			<span>show {props.remaining} more</span>
		</button>
	);
}

/** The footer hint bar, inside the outline box. */
const HINTS: readonly { readonly key: string; readonly action: string }[] = [
	{ key: "j/k", action: "select" },
	{ key: "space", action: "advance" },
	{ key: "z", action: "zoom in" },
	{ key: "⇧z", action: "zoom out" },
	{ key: "tab", action: "nest" },
	{ key: "⌥↑/↓", action: "reorder" },
	{ key: "o", action: "add child" },
	{ key: "g", action: "graph" },
	{ key: "m", action: "milestones" },
];

function pushNodeParam(nodeId: string | null) {
	const url = new URL(window.location.href);
	// Keeps a reload of the zoomed-out root on the grouped view.
	url.searchParams.set("view", "list");
	url.searchParams.set("group", "parent");
	if (nodeId) url.searchParams.set("node", nodeId);
	else url.searchParams.delete("node");
	window.history.pushState({}, "", url);
}

export default function Outline(props: OutlineProps) {
	return (
		<IslandBoundary component="Outline">
			<OutlineContent {...props} />
		</IslandBoundary>
	);
}

function OutlineContent(props: OutlineProps) {
	const store = createOutlineStore({
		ownerId: props.ownerId,
		projectId: props.project.id,
		openDecision: (id) => {
			travelTo(id);
		},
		...props.initial,
	});
	const [quickAdd, setQuickAdd] = createSignal("");
	warn_before_unload(() => quickAdd().trim().length > 0);
	const [quickAddOpen, setQuickAddOpen] = createSignal(false);
	const [lensOpen, setLensOpen] = createSignal<"graph" | "milestone" | null>(null);
	const [lensFocusId, setLensFocusId] = createSignal<string | null>(null);
	let containerRef: HTMLDivElement | undefined;
	// Set while replaying a popstate — history already moved, so navigateTo must
	// not push a duplicate entry on top of it.
	let suppressPush = false;

	onMount(() => {
		// Without preventScroll a long list opens with the tabs scrolled away.
		containerRef?.focus({ preventScroll: true });
		// Consumed once, so closing the lens or reloading doesn't bring it back.
		const url = new URL(window.location.href);
		if (url.searchParams.get("lens") === "milestones") {
			openMilestoneLens();
			url.searchParams.delete("lens");
			window.history.replaceState(window.history.state, "", url);
		}
		const onPopState = () => {
			suppressPush = true;
			run_task(
				navigateTo(new URL(window.location.href).searchParams.get("node")).finally(() => {
					suppressPush = false;
				}),
				{ component: "outline", action: "popstate-travel" },
			);
		};
		window.addEventListener("popstate", onPopState);
		onCleanup(() => {
			window.removeEventListener("popstate", onPopState);
		});
	});

	const navigateTo = async (nodeId: string | null, selectAfter: string | null = null) => {
		const data = await loadOutline(getBrowserClient(), props.project.id, nodeId);
		if (!data) {
			store.toast("couldn't load that node", "error");
			return;
		}
		store.resetView(data, selectAfter);
		if (!suppressPush) pushNodeParam(nodeId);
		track("outline_zoomed", { project_id: props.project.id, node_id: nodeId ?? "root" });
	};

	/** run_task-wrapped navigateTo — the shared sink for every zoom/travel handler. */
	const travelTo = (nodeId: string | null, selectAfter: string | null = null): void => {
		run_task(navigateTo(nodeId, selectAfter), { component: "outline", action: "travel" });
	};

	/** Zooming out keeps context — the node you zoomed out FROM stays selected. */
	const zoomOut = () => {
		const ancestors = store.ancestors();
		travelTo(ancestors[0]?.id ?? null, store.zoomTask()?.id ?? null);
	};

	const submitQuickAdd = async () => {
		const title = quickAdd();
		if (!title.trim()) return;
		await store.addChild(store.zoomTask()?.id ?? null, title);
		setQuickAdd("");
		setQuickAddOpen(false);
		// The input closes but keyboard focus is left dangling in the (now
		// removed) element unless explicitly returned to the container — every
		// other shortcut (j/k, space, Enter-to-rename, tab reparent) is guarded
		// against firing while a text input has focus, so a stray focus here
		// would silently swallow every keystroke for the rest of the session.
		containerRef?.focus();
	};

	// Shared by the "g" shortcut and the zoom header's click-equivalent button
	// (the hintbar that documents shortcuts is hidden on touch/≤480px).
	const openGraphLens = () => {
		const selected = store.selected();
		const focus = (selected && store.tasks[selected]?.id) ?? store.zoomTask()?.id ?? store.nodes().at(0)?.id;
		if (focus) {
			setLensFocusId(focus);
			setLensOpen("graph");
		}
	};

	const openMilestoneLens = () => setLensOpen("milestone");

	const onKeyDown = (e: KeyboardEvent) => {
		const target = e.target as HTMLElement;
		if (target.tagName === "INPUT" || target.tagName === "TEXTAREA") return;

		const selected = store.selected();

		if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
			e.preventDefault();
			if (!selected || !store.tasks[selected]) return;
			run_task(store.moveSibling(selected, e.key === "ArrowUp" ? "up" : "down"), {
				component: "outline",
				action: "move-sibling",
			});
			return;
		}
		if (e.key === "j" || e.key === "ArrowDown") {
			e.preventDefault();
			store.selectDelta(1);
			return;
		}
		if (e.key === "k" || e.key === "ArrowUp") {
			e.preventDefault();
			store.selectDelta(-1);
			return;
		}
		if (e.key === " ") {
			e.preventDefault();
			if (!selected) return;
			if (selected.endsWith("__compact")) {
				store.reopenCompacted(selected.replace(/__compact$/, ""));
				return;
			}
			if (selected.endsWith("__more")) {
				store.showMore(selected.replace(/__more$/, ""));
				return;
			}
			run_task(store.advance(selected), { component: "outline", action: "advance" });
			return;
		}
		if (e.key === "z" && !e.shiftKey) {
			if (selected && store.tasks[selected] && hasChildren(selected, store.tasks)) travelTo(selected);
			return;
		}
		if (e.key === "Z" || (e.key === "z" && e.shiftKey)) {
			zoomOut();
			return;
		}
		if (e.key === "Escape") {
			if (store.zoomTask()) zoomOut();
			return;
		}
		if (e.key === "o") {
			e.preventDefault();
			setQuickAddOpen(true);
			return;
		}
		if (e.key === "g") {
			openGraphLens();
			return;
		}
		if (e.key === "m") {
			openMilestoneLens();
			return;
		}
		if (e.key === "Enter") {
			if (selected && store.tasks[selected]) store.startRename(selected);
			return;
		}
		if (e.key === "Tab") {
			if (!selected || !store.tasks[selected]) return;
			e.preventDefault();
			run_task(store.reparent(selected, e.shiftKey ? "out" : "in"), { component: "outline", action: "reparent" });
		}
	};

	// LensShell focuses its own root on mount; unmounting it on close leaves
	// focus parked on <body>, silently killing every j/k/space/g/m shortcut
	// until the outline is re-clicked. Always hand focus back explicitly.
	const closeLens = () => {
		setLensOpen(null);
		containerRef?.focus();
	};

	const selectedTask = (): TaskRead | null => {
		const id = store.selected();
		return id ? (store.tasks[id] ?? null) : null;
	};

	const renderNode = (node: OutlineTreeNode) => {
		if (isCompactSummary(node.data)) {
			const data = node.data;
			return (
				<CompactRow
					count={data.count}
					selected={store.selected() === node.id}
					onOpen={() => store.reopenCompacted(data.compactSummaryFor)}
				/>
			);
		}
		if (isMoreSummary(node.data)) {
			const data = node.data;
			return (
				<MoreRow
					remaining={data.remaining}
					selected={store.selected() === node.id}
					onOpen={() => store.showMore(data.moreFor)}
				/>
			);
		}
		if (!node.data) return null;
		return (
			<OutlineRow
				task={node.data.task}
				store={store}
				onZoom={(id) => {
					travelTo(id);
				}}
			/>
		);
	};

	return (
		<div ref={containerRef} class="outline-container" data-testid="outline" tabIndex={0} onKeyDown={onKeyDown}>
			<div class="outline-head">
				<span class="outline-head-caption">grouped by parent</span>
				<a href={project_list_href(props.project.name)} class="btn btn-ghost btn-sm">
					flat list
				</a>
				{/* Click equivalents of g/m: the hint bar that documents them is hidden on touch. */}
				<div class="outline-lensbtns" data-testid="outline-lensbtns">
					<Button variant="secondary" size="sm" onClick={openGraphLens}>
						graph <Kbd>g</Kbd>
					</Button>
					<Button variant="secondary" size="sm" onClick={openMilestoneLens}>
						milestones <Kbd>m</Kbd>
					</Button>
				</div>
			</div>

			<ZoomHeader
				projectName={props.project.name}
				store={store}
				onZoomTo={(id) => {
					travelTo(id, store.zoomTask()?.id ?? null);
				}}
			/>

			<div class="outline-layout">
				<div class="outline-main">
					<Show
						when={store.nodes().length > 0}
						fallback={<Empty size="sm" title={store.zoomTask() ? "no child tasks" : "no tasks yet"} />}
					>
						<Tree
							nodes={store.nodes()}
							expanded={[...store.expanded()]}
							onExpandedChange={(ids) => store.setExpandedAll(ids)}
							renderNode={renderNode}
							showGuides
							class="outline-tree"
						/>
					</Show>

					<Show
						when={quickAddOpen()}
						fallback={
							<Button variant="ghost" size="sm" onClick={() => setQuickAddOpen(true)}>
								<Plus size={14} /> add child <Kbd>o</Kbd>
							</Button>
						}
					>
						<div class="outline-row outline-quick-add">
							<Input
								autofocus
								value={quickAdd()}
								placeholder="new task title…"
								onInput={(e) => setQuickAdd(e.currentTarget.value)}
								onKeyDown={(e) => {
									e.stopPropagation();
									if (e.key === "Enter") {
										run_task(submitQuickAdd(), { component: "outline", action: "quick-add" });
									}
									if (e.key === "Escape") {
										setQuickAdd("");
										setQuickAddOpen(false);
									}
								}}
								onBlur={() => {
									if (!quickAdd().trim()) setQuickAddOpen(false);
								}}
							/>
						</div>
					</Show>
				</div>

				<Rail
					selectedTask={selectedTask()}
					rollups={store.rollups}
					onNavigate={(id) => {
						travelTo(id);
					}}
				/>
			</div>

			<div class="outline-hintbar" aria-label="keyboard shortcuts">
				<For each={HINTS}>
					{(hint) => (
						<span>
							<Kbd>{hint.key}</Kbd> {hint.action}
						</span>
					)}
				</For>
			</div>

			<div class="outline-toasts">
				<For each={store.toasts()}>
					{(t) => (
						<div
							class={`outline-toast outline-toast-${t.kind}${t.leaving ? " outline-toast-leaving" : ""}`}
							data-testid={t.testid}
						>
							{t.message}
						</div>
					)}
				</For>
			</div>

			<Show when={lensOpen() === "graph" && lensFocusId()}>
				{(focusId) => (
					<Suspense>
						<GraphLens
							focusId={focusId()}
							onClose={closeLens}
							onZoom={(id) => {
								travelTo(id);
							}}
						/>
					</Suspense>
				)}
			</Show>

			<Show when={lensOpen() === "milestone"}>
				<Suspense>
					<MilestoneLens
						projectId={props.project.id}
						onClose={closeLens}
						onZoom={(id) => {
							travelTo(id);
						}}
					/>
				</Suspense>
			</Show>
		</div>
	);
}
