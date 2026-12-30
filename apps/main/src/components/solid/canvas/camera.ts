import { createRoot, createSignal, untrack, type Accessor } from "solid-js";

/**
 * Camera primitive for the canvas home surface. Extracted from
 * `lenses/graph-lens.tsx`'s transform/wheel/pan math (kept identical) and
 * extended per the canvas UX contract (`.plans/canvas-mock.html`): a
 * content-bounds clamp so pan/zoom never shows only void, and an
 * `is_moving` signal LOD swaps can debounce against.
 *
 * **Fluid zoom (disclosed deviation from the mock — Tom's staging feedback,
 * see AGENTS.md's Canvas section)**: wheel/pinch zoom is CONTINUOUS, never
 * snapped to a named level's exact scale. `level` is a pure function of the
 * current scale — the level whose scale BAND (bounded by the midpoints
 * between adjacent levels' scales) contains it — so LOD/culling/projections
 * always track the live scale even between named levels. The HUD buttons and
 * `+`/`-`/`0` keys still animate to an exact level scale via `zoom_to`/`fit`,
 * but that's a navigation TARGET, not a clamp on free wheel/pinch zoom.
 *
 * `zoom_to`/`zoom_in`/`zoom_out` without an explicit screen anchor keep
 * content framed rather than defaulting to the viewport center: they anchor
 * on `set_focus`'s point (world coords — callers set this to the selected
 * node's center) when one is set, else on the content-bounds center, else
 * fall back to the old viewport-center-anchored behaviour. Cursor-anchored
 * wheel zoom always passes an explicit anchor, so it's unaffected.
 *
 * Deliberately DOM-free: callers pass plain structural event shapes
 * (`WheelInput`/`PointerInput`/`KeyInput`) instead of real `WheelEvent` /
 * `PointerEvent` — native events satisfy these shapes, but it keeps this
 * module testable without a DOM and without wiring `getBoundingClientRect`.
 */

export const CAMERA_LEVELS = ["map", "neighborhood", "node", "detail"] as const;
export type CameraLevel = (typeof CAMERA_LEVELS)[number];

export type Transform = { readonly x: number; readonly y: number; readonly scale: number };
export type ContentBounds = { readonly x: number; readonly y: number; readonly w: number; readonly h: number };
export type ViewportSize = { readonly width: number; readonly height: number };
export type Point = { readonly x: number; readonly y: number };

export type WheelInput = {
	readonly offsetX: number;
	readonly offsetY: number;
	readonly deltaY: number;
	readonly ctrlKey: boolean;
	readonly preventDefault?: () => void;
};
export type PointerInput = { readonly clientX: number; readonly clientY: number };
export type KeyInput = { readonly key: string; readonly preventDefault?: () => void };

export type CameraOptions = {
	readonly initial_level?: CameraLevel;
	readonly initial_transform?: Transform;
	/** ms for a `zoom_to`/`fit` animated move to its target level's scale. 0 makes it synchronous — used by tests. */
	readonly animation_ms?: number;
	/** ms of wheel silence before `is_moving` clears (settle-debounces the LOD swap) — does NOT snap the scale itself, wheel zoom is continuous. 0 settles synchronously — used by tests. */
	readonly wheel_settle_ms?: number;
	readonly wheel_sensitivity?: number;
	readonly pan_step?: number;
	readonly clamp_margin?: number;
	readonly fit_margin?: number;
	/** Default `fit()` top inset (e.g. the toolbar height) — used by the `0`/keyboard-fit shortcut, which has no per-call way to pass one. */
	readonly fit_top_inset_px?: number;
};

export type Camera = {
	readonly transform: Accessor<Transform>;
	readonly level: Accessor<CameraLevel>;
	readonly is_moving: Accessor<boolean>;
	readonly on_wheel: (e: WheelInput) => void;
	readonly on_pointer_down: (e: PointerInput) => void;
	readonly on_pointer_move: (e: PointerInput) => void;
	readonly on_pointer_up: () => void;
	readonly zoom_to: (level: CameraLevel, anchor?: Point) => void;
	readonly zoom_in: (anchor?: Point) => void;
	readonly zoom_out: (anchor?: Point) => void;
	/** Fit ALL content, however small. `top_inset_px` reserves space at the top of the viewport. */
	readonly fit: (top_inset_px?: number) => void;
	/** The opening view (see `opening_transform`); later bounds/viewport changes re-apply it until the user navigates. */
	readonly open: () => void;
	/** Cards the opening view frames, most important first. */
	readonly set_active: (cards: readonly ContentBounds[]) => void;
	readonly set_focus: (point: Point | null) => void;
	readonly set_content_bounds: (bounds: ContentBounds | null) => void;
	readonly set_viewport: (viewport: ViewportSize) => void;
	readonly handle_key: (e: KeyInput) => void;
	readonly dispose: () => void;
};

/**
 * `map`'s value here is only the DEFAULT/fallback — before a viewport and
 * content bounds are both known (or for a caller that never sets them, e.g.
 * a bare unit test), there's nothing to fit against. Once both are known,
 * `map`'s effective scale is recomputed per camera instance by
 * `compute_map_scale` below: "fit ALL content in the viewport" (relative
 * zoom-to-forest), capped at `neighborhood` so a tiny project's map level
 * isn't blown up past its next tier. `neighborhood`/`node`/`detail` stay
 * fixed absolute scales.
 */
export const LEVEL_SCALE: Record<CameraLevel, number> = { map: 0.58, neighborhood: 0.82, node: 1, detail: 1.08 };

/** Smallest scale at which card titles (14px) are comfortably readable; the page never opens below it. */
export const READABLE_SCALE = 0.86;
/** Screen px kept clear around framed content. */
export const FRAME_MARGIN = 24;
/** Screen px reserved at the top of the viewport for the "N in view" readout. */
export const FRAME_TOP_INSET = 32;

/** One axis of a framing: centre content that fits, else keep it edge-to-edge around `focus` (or its start). */
const frame_axis = (
	origin: number,
	size: number,
	start: number,
	length: number,
	focus: number | null,
	scale: number,
): number => {
	if (size * scale <= length) return start + (length - size * scale) / 2 - origin * scale;
	const at_start = start - origin * scale;
	if (focus === null) return at_start;
	return Math.min(at_start, Math.max(start + length - (origin + size) * scale, start + length / 2 - focus * scale));
};

const union = (a: ContentBounds, b: ContentBounds): ContentBounds => {
	const x = Math.min(a.x, b.x);
	const y = Math.min(a.y, b.y);
	return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
};

/**
 * The opening view. Everything, if it fits at a readable scale; otherwise full
 * size, framed around as many of the `active` cards (most important first) as
 * fit together, or the content's top-left when there are none.
 */
export const opening_transform = (
	bounds: ContentBounds,
	active: readonly ContentBounds[],
	viewport: ViewportSize,
	margin: number,
	top_inset: number,
): Transform => {
	const width = Math.max(1, viewport.width - margin * 2);
	const height = Math.max(1, viewport.height - margin * 2 - top_inset);
	const all = Math.min(width / bounds.w, height / bounds.h);
	const scale = all >= READABLE_SCALE ? Math.min(all, LEVEL_SCALE.node) : LEVEL_SCALE.node;
	const first = active.at(0);
	const target = first
		? active.reduce((framed, card) => {
				const next = union(framed, card);
				return next.w * scale <= width && next.h * scale <= height ? next : framed;
			}, first)
		: null;
	return {
		x: frame_axis(bounds.x, bounds.w, margin, width, target ? target.x + target.w / 2 : null, scale),
		y: frame_axis(bounds.y, bounds.h, margin + top_inset, height, target ? target.y + target.h / 2 : null, scale),
		scale,
	};
};

const DEFAULT_ANIMATION_MS = 200;
const DEFAULT_WHEEL_SETTLE_MS = 140;
const DEFAULT_WHEEL_SENSITIVITY = 0.0012;
const DEFAULT_PAN_STEP = 48;
const DEFAULT_CLAMP_MARGIN = 48;
const DEFAULT_FIT_MARGIN = 40;

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

const lerp = (from: number, to: number, t: number): number => from + (to - from) * t;

const ease_out_cubic = (t: number): number => 1 - Math.pow(1 - t, 3);

/**
 * Cap `map`'s dynamic fit-to-forest scale strictly BELOW
 * `LEVEL_SCALE.neighborhood`, never exactly (or nearly) at it. A small-enough
 * project (content-sized node boxes made this common on tiny E2E fixtures —
 * see `level_for_scale`'s doc comment) can fit comfortably within
 * neighborhood's own scale, and capping too close to that value made `map`
 * and `neighborhood` PRACTICALLY indistinguishable by scale: `level_for_scale`
 * resolves the nearest level by distance, so the real decision boundary sits
 * at the MIDPOINT between the two — a 2% cap only left a ~1% band on either
 * side, fragile to float rounding and the smallest additional drift. 15%
 * gives a real, robust band (`map` unambiguously wins any scale below
 * `~0.93x` neighborhood) while still being visually reasonable — `map` stays
 * a meaningfully-more-zoomed-out tier than `neighborhood` for a tiny project,
 * not a near-duplicate of it.
 */
const MAP_SCALE_CAP_FACTOR = 0.85;

const compute_map_scale = (
	bounds: ContentBounds | null,
	viewport: ViewportSize,
	margin: number,
	top_inset: number,
): number => {
	if (!bounds || bounds.w <= 0 || bounds.h <= 0 || viewport.width <= 0 || viewport.height <= 0) return LEVEL_SCALE.map;
	const usable_w = Math.max(1, viewport.width - margin * 2);
	const usable_h = Math.max(1, viewport.height - margin * 2 - top_inset);
	const fit = Math.min(usable_w / bounds.w, usable_h / bounds.h);
	return Math.min(fit, LEVEL_SCALE.neighborhood * MAP_SCALE_CAP_FACTOR);
};

/** At a readable scale cards always draw their full content, so only these levels apply. */
const READABLE_LEVELS: readonly CameraLevel[] = ["node", "detail"];

const clamp_transform = (
	t: Transform,
	bounds: ContentBounds | null,
	viewport: ViewportSize,
	margin: number,
): Transform => {
	if (!bounds || bounds.w <= 0 || bounds.h <= 0 || viewport.width <= 0 || viewport.height <= 0) return t;
	const min_x = margin - (bounds.x + bounds.w) * t.scale;
	const max_x = viewport.width - margin - bounds.x * t.scale;
	const min_y = margin - (bounds.y + bounds.h) * t.scale;
	const max_y = viewport.height - margin - bounds.y * t.scale;
	const x = min_x <= max_x ? clamp(t.x, min_x, max_x) : (min_x + max_x) / 2;
	const y = min_y <= max_y ? clamp(t.y, min_y, max_y) : (min_y + max_y) / 2;
	return { x, y, scale: t.scale };
};

type RafHandle = number | ReturnType<typeof setTimeout>;

const raf: (cb: (t: number) => void) => RafHandle =
	typeof requestAnimationFrame === "function"
		? requestAnimationFrame
		: (cb) =>
				setTimeout(() => {
					cb(Date.now());
				}, 16);

const cancel_raf: (handle: RafHandle) => void =
	typeof cancelAnimationFrame === "function"
		? (handle) => {
				cancelAnimationFrame(handle as number);
			}
		: (handle) => {
				clearTimeout(handle);
			};

export function create_camera(opts: CameraOptions = {}): Camera {
	const animation_ms = opts.animation_ms ?? DEFAULT_ANIMATION_MS;
	const wheel_settle_ms = opts.wheel_settle_ms ?? DEFAULT_WHEEL_SETTLE_MS;
	const wheel_sensitivity = opts.wheel_sensitivity ?? DEFAULT_WHEEL_SENSITIVITY;
	const pan_step = opts.pan_step ?? DEFAULT_PAN_STEP;
	const clamp_margin = opts.clamp_margin ?? DEFAULT_CLAMP_MARGIN;
	const fit_margin = opts.fit_margin ?? DEFAULT_FIT_MARGIN;
	const fit_top_inset_px = opts.fit_top_inset_px ?? 0;

	const initial_level = opts.initial_level ?? "map";
	const initial_transform = opts.initial_transform ?? { x: 0, y: 0, scale: LEVEL_SCALE[initial_level] };

	return createRoot((dispose_root) => {
		const [transform, set_transform] = createSignal<Transform>(initial_transform);
		const [is_moving, set_is_moving] = createSignal(false);
		const [map_scale, set_map_scale] = createSignal(LEVEL_SCALE.map);

		let bounds: ContentBounds | null = null;
		let focus: Point | null = null;
		let active: readonly ContentBounds[] = [];
		let viewport: ViewportSize = { width: 0, height: 0 };
		let dragging = false;
		let last_point: Point = { x: 0, y: 0 };
		let animation_frame: RafHandle | null = null;
		let wheel_settle_timer: ReturnType<typeof setTimeout> | undefined;
		/** True once the user (or a navigation call) has taken the camera somewhere; until then bounds/viewport corrections re-fit instead of clamping. */
		let user_moved = false;

		/** Effective scale for a level — `map` is the dynamic fit-to-forest scale, every other level is fixed. */
		const level_scale = (target_level: CameraLevel): number =>
			target_level === "map" ? map_scale() : LEVEL_SCALE[target_level];

		/**
		 * The level whose scale band (bounded by midpoints to its neighbours)
		 * contains `scale` — equivalent to "nearest level by scale", just framed
		 * as bands per the fluid-zoom contract above. Ties resolve toward the
		 * LATER (more-zoomed-in) candidate (`<=`, not `<`) — a tiny project's
		 * `map_scale` is capped at `LEVEL_SCALE.neighborhood` (see
		 * `compute_map_scale`), so a small-enough graph can make `map` and
		 * `neighborhood` land on the EXACT same scale. With a strict `<`, the
		 * tie always fell back to `CAMERA_LEVELS`' first entry ("map"), which
		 * meant `zoom_to("neighborhood")` on such a project animated the
		 * transform to the right scale but `level()` (and therefore `data-lod`)
		 * silently stayed "map" — clicking the Neighborhood HUD button visibly
		 * did nothing. Preferring the later candidate on a tie always resolves
		 * to what the user actually navigated to.
		 */
		const level_for_scale = (scale: number): CameraLevel =>
			(scale >= READABLE_SCALE - 1e-6 ? READABLE_LEVELS : CAMERA_LEVELS).reduce((best, candidate) =>
				Math.abs(level_scale(candidate) - scale) <= Math.abs(level_scale(best) - scale) ? candidate : best,
			);

		// Deliberately a PLAIN function, not `createMemo` — it forwards straight
		// to the `transform`/`map_scale` signal reads, so it recomputes on every
		// call AND still participates correctly in a caller's Solid tracking
		// scope (e.g. `canvas-surface.tsx`'s `stableLevel` effect) purely because
		// the signal reads happen synchronously inside it. `createMemo` would
		// cache this — fatal under `solid-js/dist/server.js` (bun test's
		// resolved build, see camera.test.ts), whose `createMemo` runs its
		// callback ONCE and returns a fixed value forever, silently freezing
		// `level` at whatever scale was current at first read.
		const level: Accessor<CameraLevel> = () => level_for_scale(transform().scale);

		const recompute_map_scale = () => {
			set_map_scale(compute_map_scale(bounds, viewport, fit_margin, fit_top_inset_px));
		};

		const cancel_animation = () => {
			if (animation_frame !== null) {
				cancel_raf(animation_frame);
				animation_frame = null;
			}
		};
		const cancel_wheel_settle = () => {
			clearTimeout(wheel_settle_timer);
			wheel_settle_timer = undefined;
		};

		const apply_clamped = (t: Transform) => set_transform(clamp_transform(t, bounds, viewport, clamp_margin));

		/** Drops any in-flight animation so it can never overwrite a corrected framing, and clears the moving flag it owned. */
		const settle_in_place = () => {
			cancel_animation();
			if (!dragging && wheel_settle_timer === undefined) set_is_moving(false);
		};

		const animate_to = (target: Transform) => {
			cancel_animation();
			const from = untrack(transform);
			const already_there =
				Math.abs(from.x - target.x) < 0.5 &&
				Math.abs(from.y - target.y) < 0.5 &&
				Math.abs(from.scale - target.scale) < 1e-6;
			if (animation_ms <= 0 || already_there) {
				apply_clamped(target);
				if (!dragging) set_is_moving(false);
				return;
			}
			set_is_moving(true);
			const start = Date.now();
			const step = () => {
				const elapsed = Date.now() - start;
				const raw = Math.min(1, elapsed / animation_ms);
				const eased = ease_out_cubic(raw);
				apply_clamped({
					x: lerp(from.x, target.x, eased),
					y: lerp(from.y, target.y, eased),
					scale: lerp(from.scale, target.scale, eased),
				});
				if (raw < 1) {
					animation_frame = raf(step);
					return;
				}
				animation_frame = null;
				if (!dragging) set_is_moving(false);
			};
			animation_frame = raf(step);
		};

		const default_focus_world = (): Point | null => {
			if (focus) return focus;
			if (bounds && bounds.w > 0 && bounds.h > 0) return { x: bounds.x + bounds.w / 2, y: bounds.y + bounds.h / 2 };
			return null;
		};

		const zoom_to = (target_level: CameraLevel, anchor?: Point) => {
			user_moved = true;
			const t = transform();
			const target_scale = level_scale(target_level);
			const screen_point = anchor ?? { x: viewport.width / 2, y: viewport.height / 2 };
			const world_point =
				anchor !== undefined
					? { x: (anchor.x - t.x) / t.scale, y: (anchor.y - t.y) / t.scale }
					: (default_focus_world() ?? { x: (screen_point.x - t.x) / t.scale, y: (screen_point.y - t.y) / t.scale });
			animate_to({
				x: screen_point.x - world_point.x * target_scale,
				y: screen_point.y - world_point.y * target_scale,
				scale: target_scale,
			});
		};

		const step_level = (direction: 1 | -1, anchor?: Point) => {
			const index = CAMERA_LEVELS.indexOf(level());
			const next_index = clamp(index + direction, 0, CAMERA_LEVELS.length - 1);
			zoom_to(CAMERA_LEVELS[next_index], anchor);
		};

		const fit = (top_inset_px = fit_top_inset_px) => {
			user_moved = true;
			if (!bounds || bounds.w <= 0 || bounds.h <= 0) {
				animate_to({ x: 0, y: top_inset_px / 2, scale: level_scale("map") });
				return;
			}
			const usable_w = Math.max(1, viewport.width - fit_margin * 2);
			const usable_h = Math.max(1, viewport.height - fit_margin * 2 - top_inset_px);
			const all = Math.min(usable_w / bounds.w, usable_h / bounds.h);
			const scale = viewport.width > 0 ? Math.min(all, LEVEL_SCALE.node) : level_scale("map");
			animate_to({
				x: viewport.width / 2 - (bounds.x + bounds.w / 2) * scale,
				y: top_inset_px + (viewport.height - top_inset_px) / 2 - (bounds.y + bounds.h / 2) * scale,
				scale,
			});
		};

		const open = () => {
			user_moved = false;
			if (!bounds || bounds.w <= 0 || bounds.h <= 0 || viewport.width <= 0 || viewport.height <= 0) return;
			animate_to(opening_transform(bounds, active, viewport, fit_margin, fit_top_inset_px));
		};

		// Fluid zoom (see the module doc comment): wheel/pinch never snaps to a
		// level's exact scale — this timer only clears `is_moving` once wheeling
		// stops, so the settle-debounced LOD swap (`canvas-surface.tsx`'s
		// `stableLevel`) still lands on whatever band the live scale ended up in.
		const settle_wheel = () => {
			wheel_settle_timer = undefined;
			if (!dragging) set_is_moving(false);
		};

		const on_wheel = (e: WheelInput) => {
			e.preventDefault?.();
			user_moved = true;
			cancel_animation();
			const t = transform();
			const anchor = { x: e.offsetX, y: e.offsetY };
			const delta = -e.deltaY * wheel_sensitivity;
			// Continuous — clamped only to [map-fit scale, MAX_SCALE (`detail`'s
			// fixed scale)], never quantized to a named level's exact value.
			const next_scale = clamp(t.scale + delta, map_scale(), LEVEL_SCALE.detail);
			const world_x = (anchor.x - t.x) / t.scale;
			const world_y = (anchor.y - t.y) / t.scale;
			apply_clamped({ x: anchor.x - world_x * next_scale, y: anchor.y - world_y * next_scale, scale: next_scale });
			set_is_moving(true);
			cancel_wheel_settle();
			if (wheel_settle_ms <= 0) {
				settle_wheel();
				return;
			}
			wheel_settle_timer = setTimeout(settle_wheel, wheel_settle_ms);
		};

		const on_pointer_down = (e: PointerInput) => {
			cancel_animation();
			cancel_wheel_settle();
			dragging = true;
			last_point = { x: e.clientX, y: e.clientY };
			set_is_moving(true);
		};
		const on_pointer_move = (e: PointerInput) => {
			if (!dragging) return;
			user_moved = true;
			const dx = e.clientX - last_point.x;
			const dy = e.clientY - last_point.y;
			last_point = { x: e.clientX, y: e.clientY };
			const t = transform();
			apply_clamped({ x: t.x + dx, y: t.y + dy, scale: t.scale });
		};
		const on_pointer_up = () => {
			dragging = false;
			set_is_moving(false);
		};

		// `untrack` here is load-bearing, not defensive polish: both setters are
		// called from OUTSIDE this module (a caller's `createEffect` for
		// `set_content_bounds`, a `ResizeObserver` callback for `set_viewport`),
		// and Solid's dependency tracking is call-stack based — an untracked
		// read of `transform()` reads the CURRENT value to reclamp without
		// accidentally subscribing the caller's effect to it. Without this, a
		// caller effect that calls `set_content_bounds` synchronously picks up
		// `transform` as an accidental dependency; since `apply_clamped` always
		// writes a NEW object (even when numerically unchanged), every write
		// re-triggers that same effect, which reclamps and writes again —
		// a self-sustaining reactive loop that eventually stack-overflows.
		//
		// **Stale-placeholder-scale bug (found verifying the content-sized-box
		// phase)**: `onMount` calls `fit()` synchronously BEFORE the async graph
		// fetch resolves, when `bounds` is still null — that lands on the
		// PLACEHOLDER `map_scale()` default (`LEVEL_SCALE.map`, 0.58), not the
		// real fit-to-forest value. Once real data arrives, THIS function
		// recomputes the internal `map_scale` signal correctly, but previously
		// only re-CLAMPED the transform's existing (still-placeholder) scale —
		// nothing ever re-applied the corrected value to the camera. A user
		// landing on a big/sparse project could get stuck at the placeholder
		// scale (level() would then resolve to whatever named level is nearest
		// 0.58 — often "neighborhood", not "map" — a visibly wrong LOD with a
		// mostly-offscreen viewport). Fixed by snapping straight to the
		// corrected map fit WHENEVER the camera is currently sitting at exactly
		// the OLD `map_scale()` value (i.e. nothing has navigated it away from
		// the dynamic map view since) — covers both the initial-load race and
		// any later bounds change (e.g. a task added) while parked at `map`.
		// Deliberately reads/writes via `apply_clamped` directly (never
		// `animate_to`/`fit()`, which read `transform()` in a TRACKED way) so
		// this stays safe to call from inside a caller's effect.
		const snap_to_map_fit_if_parked = (previous_map_scale: number) => {
			const current = untrack(transform);
			if (Math.abs(current.scale - previous_map_scale) > 1e-6) return false;
			if (!bounds || bounds.w <= 0 || bounds.h <= 0) return false;
			const scale = untrack(map_scale);
			settle_in_place();
			apply_clamped({
				x: viewport.width / 2 - (bounds.x + bounds.w / 2) * scale,
				y: fit_top_inset_px + (viewport.height - fit_top_inset_px) / 2 - (bounds.y + bounds.h / 2) * scale,
				scale,
			});
			return true;
		};
		// Instant (untracked, un-animated) re-open used while the user hasn't
		// navigated: late bounds/viewport corrections re-frame the content
		// instead of merely clamping a stale framing.
		const refit_if_unmoved = (): boolean => {
			const b = bounds;
			if (user_moved || !b || b.w <= 0 || b.h <= 0) return false;
			if (viewport.width <= 0 || viewport.height <= 0) return false;
			settle_in_place();
			apply_clamped(opening_transform(b, active, viewport, fit_margin, fit_top_inset_px));
			return true;
		};
		const set_content_bounds = (next_bounds: ContentBounds | null) => {
			const previous_map_scale = untrack(map_scale);
			bounds = next_bounds;
			recompute_map_scale();
			if (refit_if_unmoved()) return;
			if (snap_to_map_fit_if_parked(previous_map_scale)) return;
			apply_clamped(untrack(transform));
		};
		const set_focus = (point: Point | null) => {
			focus = point;
		};
		const set_viewport = (next_viewport: ViewportSize) => {
			const previous_map_scale = untrack(map_scale);
			viewport = next_viewport;
			recompute_map_scale();
			if (refit_if_unmoved()) return;
			if (snap_to_map_fit_if_parked(previous_map_scale)) return;
			apply_clamped(untrack(transform));
		};

		// Arrows pan, +/- step the semantic zoom level, 0 fits — same vocabulary
		// slot as the outline's onKeyDown (1/2/3 depth, z zoom, f/0 fit).
		const handle_key = (e: KeyInput) => {
			const t = transform();
			if (e.key.startsWith("Arrow")) user_moved = true;
			switch (e.key) {
				case "ArrowUp":
					e.preventDefault?.();
					apply_clamped({ ...t, y: t.y + pan_step });
					return;
				case "ArrowDown":
					e.preventDefault?.();
					apply_clamped({ ...t, y: t.y - pan_step });
					return;
				case "ArrowLeft":
					e.preventDefault?.();
					apply_clamped({ ...t, x: t.x + pan_step });
					return;
				case "ArrowRight":
					e.preventDefault?.();
					apply_clamped({ ...t, x: t.x - pan_step });
					return;
				case "+":
				case "=":
					e.preventDefault?.();
					step_level(1);
					return;
				case "-":
				case "_":
					e.preventDefault?.();
					step_level(-1);
					return;
				case "0":
					e.preventDefault?.();
					fit();
					return;
				default:
					return;
			}
		};

		const dispose = () => {
			cancel_animation();
			cancel_wheel_settle();
			dispose_root();
		};

		return {
			transform,
			level,
			is_moving,
			on_wheel,
			on_pointer_down,
			on_pointer_move,
			on_pointer_up,
			zoom_to,
			zoom_in: (anchor?: Point) => {
				step_level(1, anchor);
			},
			zoom_out: (anchor?: Point) => {
				step_level(-1, anchor);
			},
			fit,
			open,
			set_active: (cards: readonly ContentBounds[]) => {
				active = cards;
			},
			set_focus,
			set_content_bounds,
			set_viewport,
			handle_key,
			dispose,
		};
	});
}
