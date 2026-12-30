import IslandBoundary from "@/components/solid/pipelines/island-boundary";
import { getBrowserClient } from "@devpad/core/ui/client";
import {
	TASK_LINK_KINDS,
	type ProjectGraphResponse,
	type ProjectViewLayoutInput,
	type Task,
	type TaskLink,
	type UpstreamBlocker,
} from "@devpad/schema";
import { Breadcrumb, type BreadcrumbItem, Empty, Kbd, Popover, SegmentedControl } from "@f0rbit/ui";
import { curveBumpX, curveBumpY, line } from "d3-shape";
import ChevronUp from "lucide-solid/icons/chevron-up";
import RotateCcw from "lucide-solid/icons/rotate-ccw";
import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { run_task } from "@/lib/run-task";
import {
	CAMERA_LEVELS,
	create_camera,
	FRAME_MARGIN,
	FRAME_TOP_INSET,
	type CameraLevel,
	type ViewportSize,
} from "./camera";
import CanvasNode, { map_pill_labelled, map_pill_shape, pill_tier } from "./canvas-node";
import {
	CANVAS_NODE_H,
	CANVAS_NODE_W,
	CLINE_H,
	apply_view_overrides,
	clip_edge_endpoints,
	direct_route,
	layout_graph,
	shape_for,
	type EdgeKind,
	type LayoutOrientation,
} from "./layout";
import { compare_tasks, stable_order } from "./pack";
import { fetch_node_projections, type NodeProjection } from "./projections";
import { build_spatial_index } from "./spatial-index";

export type CanvasSurfaceProps = {
	readonly projectId: string;
	readonly projectName: string;
	/** The project's mapped repo owner (`project.repo_url`'s first path segment) — shortens same-owner upstream refs (D4-B). */
	readonly repoOwner: string | null;
	readonly initial: ProjectGraphResponse;
};

/** "neighborhood" stays the internal level name; the HUD calls it "area". */
const LEVEL_LABEL: Record<CameraLevel, string> = {
	map: "map",
	neighborhood: "area",
	node: "node",
	detail: "detail",
};

const ZOOM_ITEMS = CAMERA_LEVELS.map((level) => ({ value: level, label: LEVEL_LABEL[level] }));

const level_of = (value: string): CameraLevel | undefined => CAMERA_LEVELS.find((level) => level === value);

/** Keyboard shortcuts, shown in the `?` popover. */
const SHORTCUTS: readonly { readonly keys: readonly string[]; readonly action: string }[] = [
	{ keys: ["+", "-"], action: "zoom level" },
	{ keys: ["0"], action: "fit" },
	{ keys: ["↑", "↓", "←", "→"], action: "pan" },
	{ keys: ["click"], action: "select" },
	{ keys: ["enter"], action: "travel into" },
	{ keys: ["esc"], action: "travel up" },
	{ keys: ["?"], action: "these shortcuts" },
];

/** Every overlay control sits inside a `[data-canvas-hud]` container: the viewport's pan
 * pointer-capture and keyboard shortcuts skip anything inside one (see `on_pointer_down`). */
const in_hud = (target: EventTarget | null): boolean =>
	target instanceof Element && target.closest("[data-canvas-hud]") !== null;

/** Same edge-kind grammar as the graph lens (`lenses/graph-lens.tsx`) — shape
 * carries the meaning (dasharray), not just color, so it survives
 * color-blindness/print. Prefixed `canvas-` since this is a separate CSS
 * scope, not a shared stylesheet with the lens. `hierarchy` (parent_id
 * structure, never a `task_link` row) is thin/muted with no dasharray or
 * arrowhead — containment, not a directional relationship. */
const EDGE_CLASS: Record<EdgeKind, string> = {
	hierarchy: "canvas-edge-hierarchy",
	blocks: "canvas-edge-blocks",
	relates_to: "canvas-edge-relates",
	discovered_from: "canvas-edge-discovered",
	references: "canvas-edge-references",
	tracks_metric: "canvas-edge-metric",
};

const arrow_id_for = (kind: TaskLink["kind"]): string => `canvas-arrow-${kind.replace(/_/g, "-")}`;

const EDGE_LABEL: Record<EdgeKind, string> = {
	hierarchy: "hierarchy",
	blocks: "blocks",
	relates_to: "relates to",
	discovered_from: "discovered from",
	references: "references",
	tracks_metric: "tracks metric",
};

/** Legend order: structural hierarchy first, then the real `task_link` kinds. */
const EDGE_LEGEND_KINDS: readonly EdgeKind[] = ["hierarchy", ...TASK_LINK_KINDS];

type EdgeChips = { readonly blocked: boolean; readonly ready: boolean };
const NO_EDGE_CHIPS: EdgeChips = { blocked: false, ready: false };

/**
 * `upstream` is a wire `Record<task_id, UpstreamBlocker[]>` — a task with no
 * blockers is usually absent entirely, so reads go through this null-safe
 * accessor (Partial<Record> semantics per the ui-css skill's "Record lies" gotcha).
 */
const upstream_of = (upstream: ProjectGraphResponse["upstream"], id: string): UpstreamBlocker[] =>
	id in upstream ? upstream[id] : [];

/**
 * Client-side simplification of `packages/core/src/services/graph/edge-summary.ts`'s
 * `blocked_count`/`ready` — the canvas already holds the WHOLE project graph
 * (tasks + links), so this derives straight from that instead of adding a
 * fourth batched fetch alongside `projections.ts`. Deliberately drops the
 * `hook`/`stale` fields the outline's `EdgeSummary` also carries — those need
 * server-side hook-table/completed_via data this surface doesn't load.
 * `upstream` (D4-B) doesn't get its own chip here (the node card shows the
 * UpstreamChip) but blocks the same way: a consumer is never `ready` while it
 * waits on another repo.
 */
function edge_chips_for(
	tasks: readonly Task[],
	links: readonly TaskLink[],
	upstream: ProjectGraphResponse["upstream"],
): Map<string, EdgeChips> {
	const incomplete_ids = new Set(tasks.filter((t) => t.progress !== "COMPLETED").map((t) => t.id));
	const blocked_by = new Map<string, number>();
	for (const link of links) {
		if (link.kind !== "blocks" || !link.dst_id || !incomplete_ids.has(link.src_id)) continue;
		blocked_by.set(link.dst_id, (blocked_by.get(link.dst_id) ?? 0) + 1);
	}
	const parents_with_open_children = new Set(
		tasks
			.filter((t): t is Task & { parent_id: string } => t.parent_id !== null && incomplete_ids.has(t.id))
			.map((t) => t.parent_id),
	);
	const now = new Date().toISOString();

	const result = new Map<string, EdgeChips>();
	for (const task of tasks) {
		const blocked_count = blocked_by.get(task.id) ?? 0;
		const waiting_on_upstream = task.id in upstream && upstream[task.id].length > 0;
		const has_incomplete_children = parents_with_open_children.has(task.id);
		const ready =
			task.progress !== "COMPLETED" &&
			(!task.start_time || task.start_time <= now) &&
			!has_incomplete_children &&
			blocked_count === 0 &&
			!waiting_on_upstream;
		result.set(task.id, { blocked: blocked_count > 0, ready });
	}
	return result;
}

/**
 * Smooths dagre's routed point lists into curved paths — matched to the
 * layout's CURRENT `rankdir` (`layout_graph` can pick either per viewport
 * aspect, see `layout.ts`): `curveBumpX` assumes a monotonic-in-x point
 * sequence (`LR`), `curveBumpY` assumes monotonic-in-y (`TB`) — using the
 * wrong one for the active orientation draws a curve that loops back on
 * itself instead of a clean bump between ranks.
 */
const line_gen_for = (rankdir: LayoutOrientation) =>
	line<{ x: number; y: number }>()
		.x((p) => p.x)
		.y((p) => p.y)
		.curve(rankdir === "TB" ? curveBumpY : curveBumpX);
const path_for = (points: readonly { x: number; y: number }[], rankdir: LayoutOrientation): string =>
	line_gen_for(rankdir)(points as { x: number; y: number }[]) ?? "";

const DOUBLE_CLICK_MS = 300;

/** A pointerdown-then-move under this many CSS px is still a click, not a drag — distinguishes "place this node" from "select this node". */
const DRAG_THRESHOLD_PX = 4;

/** Debounce window between the last drag-end and the view-state PUT — several quick re-pins in a row collapse into one write. */
const VIEW_STATE_SAVE_DEBOUNCE_MS = 500;

/** Placement-cue flash duration — mirrors the UX contract's `.placement_note` 3.6s auto-dismiss. */
const PLACEMENT_CUE_MS = 3600;

/**
 * Cell size ≈2x node footprint (per P2.4's spatial-index contract) so a
 * viewport rect only ever touches a handful of cells. The margin pads the
 * culling rect beyond the visible viewport so nodes don't pop in right at
 * the edge during a pan.
 */
const CULL_CELL_SIZE = Math.max(CANVAS_NODE_W, CANVAS_NODE_H) * 2;
const CULL_MARGIN = Math.max(CANVAS_NODE_W, CANVAS_NODE_H);

/** How long a viewport must sit still before `layoutViewport` (and therefore `layout_graph`'s orientation pick) updates — avoids re-running dagre twice on every resize-drag pixel. */
const LAYOUT_VIEWPORT_DEBOUNCE_MS = 300;

/** Coarse aspect-ratio bucket — quantizes `width/height` so a few px of scrollbar/toolbar reflow doesn't count as "orientation-worthy"; only a bucket CHANGE (e.g. portrait <-> landscape) is worth a re-layout. */
const ORIENTATION_ASPECT_BUCKET_STEP = 0.15;
const aspect_bucket = (viewport: ViewportSize): number =>
	viewport.height > 0 ? Math.round(viewport.width / viewport.height / ORIENTATION_ASPECT_BUCKET_STEP) : 0;

const EMPTY_LAYOUT_STATE: ProjectViewLayoutInput = { pins: {} };

/**
 * Full-viewport canvas home surface. Lives at its own route (`canvas.astro`)
 * with ZERO IA change: no nav links/tabs point here yet (P4). Click selects;
 * dblclick/Enter travel semantically into a node (P3.4); dragging a node
 * pins its position (P3.3); node/detail LOD lazily loads batched
 * projections (P3.2).
 */
export default function CanvasSurface(props: CanvasSurfaceProps) {
	return (
		<IslandBoundary component="CanvasSurface">
			<CanvasSurfaceContent {...props} />
		</IslandBoundary>
	);
}

function CanvasSurfaceContent(props: CanvasSurfaceProps) {
	const [data, setData] = createSignal<ProjectGraphResponse>(props.initial);
	const [selectedId, setSelectedId] = createSignal<string | null>(null);
	const [viewportSize, setViewportSize] = createSignal<ViewportSize>({ width: 0, height: 0 });
	// A SEPARATE, DEBOUNCED copy of `viewportSize` feeds `layout_graph`'s
	// orientation pick — re-running dagre TWICE (once per `rankdir`
	// candidate) on every resize pixel would be wasteful and would jitter
	// node positions mid-drag. Only updates once the viewport's ASPECT
	// crosses into a new coarse bucket (`aspect_bucket`) after
	// `LAYOUT_VIEWPORT_DEBOUNCE_MS` of no further resizing — a portrait <->
	// landscape flip is "orientation-worthy"; a few px of scrollbar/toolbar
	// reflow is not.
	const [layoutViewport, setLayoutViewport] = createSignal<ViewportSize>({ width: 0, height: 0 });
	const [pins, setPins] = createSignal<ProjectViewLayoutInput["pins"]>({});
	const [dragPreview, setDragPreview] = createSignal<{ id: string; x: number; y: number } | null>(null);
	const [ancestors, setAncestors] = createSignal<Task[]>([]);
	const [projections, setProjections] = createSignal<Map<string, NodeProjection>>(new Map());
	const [placementCueIds, setPlacementCueIds] = createSignal<ReadonlySet<string>>(new Set());
	let viewportRef: HTMLDivElement | undefined;

	const camera = create_camera({ fit_margin: FRAME_MARGIN, fit_top_inset_px: FRAME_TOP_INSET });
	onCleanup(() => {
		camera.dispose();
	});
	const transform = camera.transform;

	const [layoutPending, setLayoutPending] = createSignal(false);
	const [initialFitDone, setInitialFitDone] = createSignal(false);
	const [initialLoaded, setInitialLoaded] = createSignal(false);
	const ready = () => initialFitDone() && initialLoaded() && !layoutPending();
	// Latched: cards stay hidden until first framed, so none is painted in the wrong place.
	const [revealed, setRevealed] = createSignal(false);
	createEffect(() => {
		if (ready()) setRevealed(true);
	});

	let layoutViewportTimer: ReturnType<typeof setTimeout> | undefined;
	// The very FIRST REAL (non-zero) measurement applies immediately (no
	// debounce) — it's not a resize-drag pixel to coalesce. The `{0,0}`
	// placeholder the signal starts with must NOT consume this: it used to,
	// so the real first measurement was debounced and the orientation flipped
	// (LR -> TB) ~300ms after load.
	let has_measured_viewport = false;
	createEffect(() => {
		const vp = viewportSize();
		clearTimeout(layoutViewportTimer);
		if (vp.width <= 0 || vp.height <= 0) return;
		if (!has_measured_viewport) {
			has_measured_viewport = true;
			setLayoutViewport(vp);
			setLayoutPending(false);
			return;
		}
		setLayoutPending(true);
		layoutViewportTimer = setTimeout(() => {
			setLayoutViewport((prev) => (aspect_bucket(prev) === aspect_bucket(vp) ? prev : vp));
			setLayoutPending(false);
		}, LAYOUT_VIEWPORT_DEBOUNCE_MS);
	});
	onCleanup(() => {
		clearTimeout(layoutViewportTimer);
	});

	// The free-card order is fixed for the session: a status change must not reshuffle the grid.
	let card_order: readonly string[] = [];
	const layout = createMemo(() => {
		const { tasks, links, upstream } = data();
		card_order = stable_order(card_order, tasks);
		const extra_height = new Map(
			tasks.map((t) => [t.id, (t.issue ? CLINE_H : 0) + (upstream_of(upstream, t.id).length > 0 ? CLINE_H : 0)]),
		);
		return layout_graph(tasks, links, undefined, layoutViewport(), { order: card_order, extra_height });
	});
	const edgeChips = createMemo(() => edge_chips_for(data().tasks, data().links, data().upstream));
	/** Graph rows carry the AD-19 ownership facts — layout nodes hold the plain `Task`, so the chip props read them from here. */
	const graphTaskById = createMemo(() => new Map(data().tasks.map((t) => [t.id, t])));
	const connectionCounts = createMemo(() => {
		const counts = new Map<string, number>();
		for (const link of data().links) {
			counts.set(link.src_id, (counts.get(link.src_id) ?? 0) + 1);
			if (link.dst_id) counts.set(link.dst_id, (counts.get(link.dst_id) ?? 0) + 1);
		}
		return counts;
	});
	const [shortcutsOpen, setShortcutsOpen] = createSignal(false);
	const pillTier = createMemo(() => pill_tier(transform().scale));
	const placedLayout = createMemo(() => apply_view_overrides(layout(), undefined, pins()));
	const nodeById = createMemo(() => new Map(placedLayout().nodes.map((node) => [node.task.id, node])));

	/** What the opening view frames: work in progress, else ready or high-priority work. */
	const activeTasks = createMemo(() => {
		const chips = edgeChips();
		const open = data().tasks.filter((t) => t.progress !== "COMPLETED");
		const doing = open.filter((t) => t.progress === "IN_PROGRESS");
		const pool = doing.length > 0 ? doing : open.filter((t) => chips.get(t.id)?.ready || t.priority === "HIGH");
		return pool.toSorted(compare_tasks);
	});

	createEffect(() => {
		const l = placedLayout();
		const by_id = nodeById();
		camera.set_active(
			activeTasks().flatMap((task) => {
				const node = by_id.get(task.id);
				if (!node) return [];
				const h = node.h ?? CANVAS_NODE_H;
				return [{ x: node.x - CANVAS_NODE_W / 2, y: node.y - h / 2, w: CANVAS_NODE_W, h }];
			}),
		);
		camera.set_content_bounds(l.nodes.length > 0 ? l.bounds : null);
	});

	/** How many cards have their centre on screen right now. */
	const viewCounts = createMemo(() => {
		const viewport = viewportSize();
		const t = transform();
		const nodes = placedLayout().nodes;
		const in_view = nodes.filter((node) => {
			const x = node.x * t.scale + t.x;
			const y = node.y * t.scale + t.y;
			return x >= 0 && x <= viewport.width && y >= 0 && y <= viewport.height;
		}).length;
		return { in_view, off_screen: viewport.width > 0 ? nodes.length - in_view : 0 };
	});

	// Keeps `zoom_to`/HUD level buttons framed on the selected node instead of
	// drifting to the content-bounds center once something is selected — see
	// camera.ts's `zoom_to` doc comment.
	createEffect(() => {
		const id = selectedId();
		const node = id === null ? undefined : placedLayout().nodes.find((n) => n.task.id === id);
		camera.set_focus(node ? { x: node.x, y: node.y } : null);
	});

	// Rebuilt only when the (possibly pin-overridden) layout changes — queried
	// below against the current viewport world rect for cheap per-frame culling.
	const spatialIndex = createMemo(() => {
		const l = placedLayout();
		return build_spatial_index(
			l.nodes.map((node) => ({
				id: node.task.id,
				x: node.x - CANVAS_NODE_W / 2,
				y: node.y - (node.h ?? CANVAS_NODE_H) / 2,
				w: CANVAS_NODE_W,
				h: node.h ?? CANVAS_NODE_H,
			})),
			CULL_CELL_SIZE,
		);
	});

	// null (not yet measured) means "render everything" — never cull before
	// we know the real viewport size.
	const visibleIds = createMemo((): ReadonlySet<string> | null => {
		const viewport = viewportSize();
		if (viewport.width <= 0 || viewport.height <= 0) return null;
		const t = transform();
		const rect = {
			x: -t.x / t.scale - CULL_MARGIN,
			y: -t.y / t.scale - CULL_MARGIN,
			w: viewport.width / t.scale + CULL_MARGIN * 2,
			h: viewport.height / t.scale + CULL_MARGIN * 2,
		};
		return spatialIndex().query(rect);
	});

	const is_visible = (id: string): boolean => {
		const visible = visibleIds();
		return visible === null || visible.has(id);
	};

	// LOD swap only lands once the camera settles — swapping mid-animation
	// (e.g. map -> node body content appearing halfway through a zoom_to
	// tween) is exactly the thrash the UX contract calls out to avoid.
	const [stableLevel, setStableLevel] = createSignal<CameraLevel>(camera.level());
	createEffect(() => {
		const moving = camera.is_moving();
		const level = camera.level();
		if (!moving) setStableLevel(level);
	});

	// P3.2 — lazy, batched, ONE-TIME (per project graph revalidate) load once
	// the camera first reaches node/detail LOD; map/neighborhood never fetch
	// anything extra, and there's no per-node fan-out once loaded.
	let projections_loaded = false;
	createEffect(() => {
		const level = stableLevel();
		// Waits for the first graph read, which would otherwise mark this load stale.
		if (!initialLoaded() || (level !== "node" && level !== "detail")) return;
		if (projections_loaded) return;
		projections_loaded = true;
		run_task(
			fetch_node_projections(getBrowserClient(), props.projectId, data().tasks, data().links).then(setProjections),
			{ component: "canvas-surface", action: "load-projections" },
		);
	});

	// P3.3 — one-time placement cue for agent-created nodes the first time the
	// camera leaves `map` (mirrors the UX contract's single `placement_note`
	// flash rather than re-showing on every subsequent zoom).
	let cue_shown = false;
	createEffect(() => {
		if (cue_shown || stableLevel() === "map") return;
		const ids = placedLayout().programmaticIds;
		if (ids.size === 0) return;
		cue_shown = true;
		setPlacementCueIds(ids);
		setTimeout(() => setPlacementCueIds(new Set()), PLACEMENT_CUE_MS);
	});

	const revalidate = async () => {
		const result = await getBrowserClient().projects.graph(props.projectId);
		if (result.ok) {
			setData(result.value);
			projections_loaded = false;
		}
	};

	// Fire-and-forget, last-write-wins — a failed save leaves the pin live in
	// memory (never silently reverted, which would surprise a user mid-drag)
	// but surfaces via `saveFailed` so `.canvas-layout-pins` can say
	// "unsaved" instead of implying the pin persisted.
	const [saveFailed, setSaveFailed] = createSignal(false);
	const save_view_state = (next_layout: ProjectViewLayoutInput) => {
		run_task(
			getBrowserClient()
				.projects.putViewState(props.projectId, next_layout)
				.then((result) => {
					setSaveFailed(!result.ok);
				}),
			{ component: "canvas-surface", action: "save-view-state" },
		);
	};

	let save_timer: ReturnType<typeof setTimeout> | undefined;
	onCleanup(() => {
		clearTimeout(save_timer);
	});
	const schedule_save = (next_pins: ProjectViewLayoutInput["pins"]) => {
		clearTimeout(save_timer);
		save_timer = setTimeout(() => {
			save_view_state({ pins: next_pins });
		}, VIEW_STATE_SAVE_DEBOUNCE_MS);
	};

	const reset_layout = () => {
		clearTimeout(save_timer);
		setPins({});
		save_view_state(EMPTY_LAYOUT_STATE);
	};

	onMount(() => {
		const viewport = viewportRef;
		if (!viewport) return;

		// The first non-zero size drives the initial framing: viewport first,
		// then the signal (unbatched, so the layout memo + `set_content_bounds`
		// effect flush synchronously), then open against the settled bounds.
		let initial_fit_done = false;
		const observer = new ResizeObserver((entries) => {
			const entry = entries[0];
			const size = { width: entry.contentRect.width, height: entry.contentRect.height };
			if (!initial_fit_done && (size.width <= 0 || size.height <= 0)) return;
			camera.set_viewport(size);
			setViewportSize(size);
			if (initial_fit_done) return;
			initial_fit_done = true;
			camera.open();
			setInitialFitDone(true);
		});
		observer.observe(viewport);
		onCleanup(() => {
			observer.disconnect();
		});

		// Non-passive — the camera's stepped zoom needs to preventDefault the
		// page scroll on every wheel tick, which a passive listener can't do.
		const on_wheel = (e: WheelEvent) => {
			e.preventDefault();
			const rect = viewport.getBoundingClientRect();
			camera.on_wheel({
				offsetX: e.clientX - rect.left,
				offsetY: e.clientY - rect.top,
				deltaY: e.deltaY,
				ctrlKey: e.ctrlKey,
			});
		};
		viewport.addEventListener("wheel", on_wheel, { passive: false });
		onCleanup(() => {
			viewport.removeEventListener("wheel", on_wheel);
		});

		run_task(
			Promise.all([
				revalidate(),
				getBrowserClient()
					.projects.getViewState(props.projectId)
					.then((result) => {
						if (result.ok) setPins(result.value.pins);
					}),
			]).finally(() => {
				setInitialLoaded(true);
			}),
			{ component: "canvas-surface", action: "initial-load" },
		);
	});

	let dragging = false;
	const on_pointer_down = (e: PointerEvent) => {
		// A pointerdown on a node card is a click/dblclick/drag candidate, not a
		// pan. Every HUD control needs the same bail: `setPointerCapture` below
		// re-targets the FOLLOWING pointerup at the viewport, and Chromium drops
		// the synthesized `click` when its up-target differs from its
		// down-target, so capturing on a HUD pointerdown silently eats the click.
		// Every overlay container carries `data-canvas-hud`, so one selector
		// covers them all.
		const target = e.target;
		if (target instanceof Element && target.closest("[data-canvas-node], [data-canvas-hud]")) return;
		dragging = true;
		camera.on_pointer_down(e);
		const current_target = e.currentTarget;
		if (current_target instanceof Element) current_target.setPointerCapture(e.pointerId);
	};
	const on_pointer_move = (e: PointerEvent) => {
		if (!dragging) return;
		camera.on_pointer_move(e);
	};
	const on_pointer_up = () => {
		dragging = false;
		camera.on_pointer_up();
	};

	// P3.3 — node placement drag. Never shares the viewport's pointer capture
	// (the guard above already excludes `[data-canvas-node]`), so this can
	// freely track its own window-level listeners without fighting pan.
	let node_drag: {
		id: string;
		startX: number;
		startY: number;
		originX: number;
		originY: number;
		moved: boolean;
	} | null = null;
	let suppress_click_for: string | null = null;

	const on_node_drag_move = (e: PointerEvent) => {
		if (!node_drag) return;
		const dx_screen = e.clientX - node_drag.startX;
		const dy_screen = e.clientY - node_drag.startY;
		if (!node_drag.moved && Math.hypot(dx_screen, dy_screen) < DRAG_THRESHOLD_PX) return;
		node_drag.moved = true;
		const scale = transform().scale;
		setDragPreview({
			id: node_drag.id,
			x: node_drag.originX + dx_screen / scale,
			y: node_drag.originY + dy_screen / scale,
		});
	};
	const on_node_drag_up = () => {
		window.removeEventListener("pointermove", on_node_drag_move);
		if (node_drag?.moved) {
			const preview = dragPreview();
			if (preview) {
				const next_pins = { ...pins(), [preview.id]: { x: preview.x, y: preview.y } };
				setPins(next_pins);
				schedule_save(next_pins);
			}
			suppress_click_for = node_drag.id;
			// The drop re-renders the card, so often no click follows: don't swallow the next real one.
			setTimeout(() => {
				suppress_click_for = null;
			}, 0);
		}
		setDragPreview(null);
		node_drag = null;
	};
	// `typeof window` guard — this cleanup runs unconditionally at dispose
	// (including during Astro's server-side render pass, where `window`
	// doesn't exist), regardless of whether a drag ever actually attached
	// the listener.
	onCleanup(() => {
		if (typeof window !== "undefined") window.removeEventListener("pointermove", on_node_drag_move);
	});

	const on_node_pointer_down = (id: string, e: PointerEvent) => {
		const node = placedLayout().nodes.find((n) => n.task.id === id);
		if (!node) return;
		node_drag = { id, startX: e.clientX, startY: e.clientY, originX: node.x, originY: node.y, moved: false };
		window.addEventListener("pointermove", on_node_drag_move);
		window.addEventListener("pointerup", on_node_drag_up, { once: true });
	};

	/** Semantic travel (P3.4) — reuses the same `tasks.ancestors()` primitive the outline uses for its breadcrumb; the canvas already holds the whole project graph (unlike the outline's windowed `tree()` reads) so travel only needs to move the camera + swap the ancestor chain, not re-fetch node data. */
	const travel_to = async (id: string) => {
		setSelectedId(id);
		camera.zoom_to("detail");
		const result = await getBrowserClient().tasks.ancestors(id);
		if (result.ok) setAncestors(result.value);
	};

	const travel_up = () => {
		const parent = ancestors().at(0) ?? null;
		if (parent) {
			run_task(travel_to(parent.id), { component: "canvas-surface", action: "travel" });
			return;
		}
		setSelectedId(null);
		setAncestors([]);
		camera.zoom_to("neighborhood");
	};

	let pending_id: string | null = null;
	let pending_timer: ReturnType<typeof setTimeout> | undefined;
	onCleanup(() => {
		clearTimeout(pending_timer);
	});

	const on_node_select = (id: string) => {
		if (suppress_click_for === id) {
			suppress_click_for = null;
			return;
		}
		if (pending_id === id && pending_timer) {
			clearTimeout(pending_timer);
			pending_timer = undefined;
			pending_id = null;
			run_task(travel_to(id), { component: "canvas-surface", action: "travel" });
			return;
		}
		pending_id = id;
		pending_timer = setTimeout(() => {
			setSelectedId(id);
			pending_timer = undefined;
			pending_id = null;
		}, DOUBLE_CLICK_MS);
	};

	const node_position = (node: { task: Task; x: number; y: number }) => {
		const preview = dragPreview();
		return preview && preview.id === node.task.id ? { x: preview.x, y: preview.y } : { x: node.x, y: node.y };
	};

	const selected_edge_ids = createMemo((): ReadonlySet<string> => {
		const id = selectedId();
		if (id === null) return new Set();
		return new Set(
			placedLayout()
				.edges.filter((edge) => edge.src_id === id || edge.dst_id === id)
				.map((edge) => edge.id),
		);
	});

	/** Clips each edge's endpoints to the node's ACTUAL rendered shape at the
	 * current LOD/scale (`shape_for` — a box everywhere except a non-fold
	 * kind's `map` dot, which is a circle), so arrowheads/lines land exactly
	 * on the visible border rather than dagre's raw routed points (which
	 * target the STATIC layout box, leaving a visible gap to a shrunk `map`
	 * dot — Tom's staging screenshot: "the lines don't reach"). Depends on
	 * `stableLevel()`/`transform().scale` (not just `placedLayout()`), so this
	 * recomputes whenever the camera moves, matching the CSS `scale(clamp(...))`
	 * every `.canvas-node[data-lod="map"]` renders with. While a node is being
	 * actively dragged (before the drag ends and `pins()` commits —
	 * `apply_view_overrides` only rewrites touching edges to a fresh
	 * `direct_route` on a COMMITTED pin), every edge touching it gets the same
	 * `direct_route` treatment here so it follows the pointer smoothly instead
	 * of keeping dagre's stale bend points until the drag ends (the same class
	 * of artifact `apply_view_overrides` fixes for the persisted case). */
	const renderableEdges = createMemo(() => {
		const by_id = nodeById();
		const dragging_id = dragPreview()?.id ?? null;
		const level = stableLevel();
		const canvas_scale = transform().scale;
		const tier = pill_tier(canvas_scale);
		return placedLayout()
			.edges.filter((edge) => is_visible(edge.src_id) || is_visible(edge.dst_id))
			.flatMap((edge) => {
				const src = by_id.get(edge.src_id);
				const dst = by_id.get(edge.dst_id);
				if (!src || !dst) return [];
				const src_pos = node_position(src);
				const dst_pos = node_position(dst);
				const is_dragging_edge = dragging_id !== null && (edge.src_id === dragging_id || edge.dst_id === dragging_id);
				const raw_points = is_dragging_edge ? direct_route(src_pos, dst_pos) : edge.points;
				const shape = ({ task, h }: { task: Task; h?: number }) =>
					level === "map"
						? map_pill_shape(task, canvas_scale, map_pill_labelled(task, tier, task.id === selectedId()))
						: shape_for(task, level, canvas_scale, h);
				const points = clip_edge_endpoints(
					raw_points,
					{ x: src_pos.x, y: src_pos.y, shape: shape(src) },
					{ x: dst_pos.x, y: dst_pos.y, shape: shape(dst) },
				);
				return [{ ...edge, points }];
			});
	});

	const pinnedCount = () => Object.keys(pins()).length;
	const currentTitle = () => {
		const id = selectedId();
		if (id === null) return null;
		return data().tasks.find((t) => t.id === id)?.title ?? null;
	};
	const crumbs = createMemo((): BreadcrumbItem[] => [
		{
			label: (
				<button
					type="button"
					class="canvas-crumb-btn"
					onClick={() => {
						travel_up();
					}}
				>
					{props.projectName}
				</button>
			),
		},
		...[...ancestors()].toReversed().map((ancestor) => ({
			label: (
				<button
					type="button"
					class="canvas-crumb-btn"
					onClick={() => {
						run_task(travel_to(ancestor.id), { component: "canvas-surface", action: "travel" });
					}}
				>
					{ancestor.title}
				</button>
			),
		})),
		{ label: <span data-testid="canvas-crumb-current">{currentTitle() ?? "home"}</span> },
	]);

	return (
		<div class="canvas-surface">
			<div class="canvas-toolbar" data-canvas-hud data-testid="canvas-toolbar">
				<Breadcrumb class="canvas-crumbs" label="canvas location" items={crumbs()} data-testid="canvas-breadcrumb" />
				<span class="canvas-toolbar-spacer" />
				<Show when={pinnedCount() > 0 || saveFailed()}>
					<p class="canvas-layout-pins">
						<Show when={pinnedCount() > 0}>
							<strong>{`${String(pinnedCount())} pinned`}</strong>
						</Show>
						<Show when={saveFailed()}>
							<span class="canvas-layout-unsaved" data-testid="canvas-layout-unsaved">
								unsaved
							</span>
						</Show>
						<Show when={pinnedCount() > 0}>
							<button type="button" class="canvas-tool-btn" data-testid="canvas-reset-layout" onClick={reset_layout}>
								<RotateCcw size={12} aria-hidden="true" />
								reset layout
							</button>
						</Show>
					</p>
				</Show>
				<button
					type="button"
					class="canvas-tool-btn"
					data-testid="canvas-fit"
					onClick={() => {
						if (stableLevel() === "map") camera.open();
						else camera.fit();
					}}
				>
					{stableLevel() === "map" ? "active work" : "fit all"}
					<Show when={stableLevel() !== "map"}>
						<Kbd>0</Kbd>
					</Show>
				</button>
				<SegmentedControl
					class="canvas-zoom"
					size="sm"
					label="zoom level"
					items={ZOOM_ITEMS}
					value={stableLevel()}
					onChange={(value) => {
						const level = level_of(value);
						if (level) camera.zoom_to(level);
					}}
				/>
			</div>

			<div
				ref={viewportRef}
				class="canvas-viewport"
				classList={{ "canvas-viewport-moving": camera.is_moving() }}
				data-testid="canvas-viewport"
				data-canvas-ready={ready() ? "true" : "false"}
				data-camera-settled={String(!camera.is_moving())}
				data-layout-rankdir={placedLayout().rankdir}
				aria-label="project canvas"
				tabIndex={0}
				onPointerDown={on_pointer_down}
				onPointerMove={on_pointer_move}
				onPointerUp={on_pointer_up}
				onPointerLeave={on_pointer_up}
				onKeyDown={(e) => {
					// HUD controls own their keys (Escape in a popover).
					if (in_hud(e.target)) return;
					if (e.key === "?") {
						e.preventDefault();
						setShortcutsOpen((open) => !open);
						return;
					}
					if ((e.key === "Escape" || e.key === "Backspace") && (selectedId() !== null || ancestors().length > 0)) {
						e.preventDefault();
						travel_up();
						return;
					}
					if (e.key === "Enter" && selectedId() !== null) {
						const id = selectedId();
						if (id) run_task(travel_to(id), { component: "canvas-surface", action: "travel" });
						return;
					}
					camera.handle_key(e);
				}}
			>
				<Show when={viewCounts().off_screen > 0}>
					<p class="canvas-hud canvas-hud-view canvas-hud-glass" data-canvas-hud data-testid="canvas-view-count">
						{`${String(viewCounts().in_view)} in view · ${String(viewCounts().off_screen)} off screen`}
					</p>
				</Show>
				<Show when={data().tasks.length === 0}>
					<div class="canvas-empty">
						<Empty title="no tasks yet" description="tasks you add to this project show up here" />
					</div>
				</Show>

				<div
					class="canvas-world"
					classList={{
						"canvas-world-moving": camera.is_moving() || !ready(),
						"canvas-world-pending": !revealed(),
					}}
					style={{
						transform: `translate(${String(transform().x)}px, ${String(transform().y)}px) scale(${String(transform().scale)})`,
						// Exposed so map-tier dots/fold-pills can counter-scale themselves
						// back up to a legible on-screen floor (`.canvas-node[data-lod="map"]`
						// in main.css) — the SAME "stay legible regardless of camera zoom"
						// idea as `.canvas-edge`'s `vector-effect: non-scaling-stroke`,
						// generalised to plain HTML elements via a CSS custom property.
						"--canvas-scale": String(transform().scale),
					}}
				>
					<svg class="canvas-edges" aria-hidden="true">
						<defs>
							<For each={TASK_LINK_KINDS}>
								{(kind) => (
									<marker
										id={arrow_id_for(kind)}
										viewBox="0 0 10 10"
										refX="9"
										refY="5"
										markerWidth="7"
										markerHeight="7"
										orient="auto-start-reverse"
									>
										<path d="M0,0 L10,5 L0,10 z" class={`canvas-arrowhead ${EDGE_CLASS[kind]}-arrowhead`} />
									</marker>
								)}
							</For>
						</defs>
						<For each={renderableEdges()}>
							{(edge) => (
								<path
									d={path_for(edge.points, placedLayout().rankdir)}
									class={`canvas-edge ${EDGE_CLASS[edge.kind]}`}
									classList={{ "canvas-edge-selected": selected_edge_ids().has(edge.id) }}
									data-edge-kind={edge.kind}
									data-edge-src={edge.src_id}
									data-edge-dst={edge.dst_id}
									marker-end={edge.kind === "hierarchy" ? undefined : `url(#${arrow_id_for(edge.kind)})`}
								/>
							)}
						</For>
					</svg>
					<Show when={placedLayout().unlinked}>
						{(label) => (
							<p
								class="canvas-unlinked"
								data-testid="canvas-unlinked"
								style={{ left: `${String(label().x)}px`, top: `${String(label().y)}px` }}
							>
								{`${String(label().count)} unlinked`}
							</p>
						)}
					</Show>
					<For each={placedLayout().nodes}>
						{(node) => (
							<CanvasNode
								task={node.task}
								x={node_position(node).x}
								y={node_position(node).y}
								height={node.h ?? CANVAS_NODE_H}
								unlinked={placedLayout().isolates?.has(node.task.id) ?? false}
								level={stableLevel()}
								selected={selectedId() === node.task.id}
								visible={is_visible(node.task.id)}
								pinned={Object.hasOwn(pins(), node.task.id)}
								programmatic={placedLayout().programmaticIds.has(node.task.id)}
								blocked={(edgeChips().get(node.task.id) ?? NO_EDGE_CHIPS).blocked}
								ready={(edgeChips().get(node.task.id) ?? NO_EDGE_CHIPS).ready}
								issue={graphTaskById().get(node.task.id)?.issue ?? null}
								upstream={upstream_of(data().upstream, node.task.id)}
								repoOwner={props.repoOwner}
								connections={connectionCounts().get(node.task.id) ?? 0}
								labelled={map_pill_labelled(node.task, pillTier(), selectedId() === node.task.id)}
								showPlacementCue={placementCueIds().has(node.task.id)}
								projection={
									stableLevel() === "node" || stableLevel() === "detail"
										? (projections().get(node.task.id) ?? null)
										: undefined
								}
								onSelect={on_node_select}
								onPointerDownNode={on_node_pointer_down}
							/>
						)}
					</For>
				</div>
			</div>

			<div class="canvas-hud-bottom" data-canvas-hud>
				<div class="canvas-hud-group">
					<Popover
						label="edge legend"
						placement="top-start"
						trigger={(trigger) => (
							<button {...trigger} type="button" class="canvas-hud-glass canvas-hud-btn">
								legend
								<ChevronUp size={12} aria-hidden="true" />
							</button>
						)}
					>
						<ul class="canvas-legend" data-testid="canvas-legend">
							<For each={EDGE_LEGEND_KINDS}>
								{(kind) => (
									<li class="canvas-legend-item">
										<svg class="canvas-legend-swatch" viewBox="0 0 24 10" aria-hidden="true">
											<line
												x1="0"
												y1="5"
												x2={kind === "hierarchy" ? 24 : 16}
												y2="5"
												class={`canvas-edge ${EDGE_CLASS[kind]}`}
											/>
											<Show when={kind !== "hierarchy"}>
												<path d="M15,1 L23,5 L15,9 z" class={`canvas-arrowhead ${EDGE_CLASS[kind]}-arrowhead`} />
											</Show>
										</svg>
										{EDGE_LABEL[kind]}
									</li>
								)}
							</For>
						</ul>
						<p class="canvas-legend-layout text-faint" data-testid="canvas-layout-status">
							layout {pinnedCount() > 0 ? `${String(pinnedCount())} pinned` : "auto"} · dagre{" "}
							<span data-testid="canvas-layout-rankdir">{placedLayout().rankdir}</span>
						</p>
					</Popover>
				</div>
				<Show when={renderableEdges().length > 0}>
					<p class="canvas-caption">Solid: parent to child · Dashed arrow: blocks</p>
				</Show>
				<Popover
					label="keyboard shortcuts"
					placement="top-end"
					open={shortcutsOpen()}
					onOpenChange={setShortcutsOpen}
					trigger={(trigger) => (
						<button {...trigger} type="button" class="canvas-hud-glass canvas-hud-btn">
							<Kbd>?</Kbd>
							shortcuts
						</button>
					)}
				>
					<dl class="canvas-shortcuts">
						<For each={SHORTCUTS}>
							{(shortcut) => (
								<>
									<dt>
										<For each={shortcut.keys}>{(key) => <Kbd>{key}</Kbd>}</For>
									</dt>
									<dd>{shortcut.action}</dd>
								</>
							)}
						</For>
					</dl>
				</Popover>
			</div>
		</div>
	);
}
