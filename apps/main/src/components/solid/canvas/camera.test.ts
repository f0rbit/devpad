import { describe, expect, test } from "bun:test";
import { CAMERA_LEVELS, create_camera, LEVEL_SCALE, type WheelInput } from "./camera";

const wheel = (partial: Partial<WheelInput>): WheelInput => ({
	offsetX: 0,
	offsetY: 0,
	deltaY: 0,
	ctrlKey: false,
	...partial,
});

describe("camera cursor-anchor invariance", () => {
	test("world point under the cursor is unchanged after a wheel zoom", () => {
		const camera = create_camera({ wheel_settle_ms: 100_000 }); // never settles mid-assertion
		camera.set_viewport({ width: 800, height: 600 });

		const anchor = { offsetX: 300, offsetY: 200 };
		const before = camera.transform();
		const world_before = {
			x: (anchor.offsetX - before.x) / before.scale,
			y: (anchor.offsetY - before.y) / before.scale,
		};

		camera.on_wheel(wheel({ ...anchor, deltaY: -120 }));

		const after = camera.transform();
		const world_after = { x: (anchor.offsetX - after.x) / after.scale, y: (anchor.offsetY - after.y) / after.scale };

		expect(world_after.x).toBeCloseTo(world_before.x, 6);
		expect(world_after.y).toBeCloseTo(world_before.y, 6);
		expect(after.scale).toBeGreaterThan(before.scale);

		camera.dispose();
	});

	test("ctrl+wheel (pinch) also preserves the anchored world point", () => {
		const camera = create_camera({ wheel_settle_ms: 100_000, initial_transform: { x: 0, y: 0, scale: 0.9 } });
		camera.set_viewport({ width: 800, height: 600 });

		const anchor = { offsetX: 120, offsetY: 90 };
		const before = camera.transform();
		const world_before = {
			x: (anchor.offsetX - before.x) / before.scale,
			y: (anchor.offsetY - before.y) / before.scale,
		};

		camera.on_wheel(wheel({ ...anchor, deltaY: 80, ctrlKey: true }));

		const after = camera.transform();
		const world_after = { x: (anchor.offsetX - after.x) / after.scale, y: (anchor.offsetY - after.y) / after.scale };

		expect(world_after.x).toBeCloseTo(world_before.x, 6);
		expect(world_after.y).toBeCloseTo(world_before.y, 6);
		expect(after.scale).toBeLessThan(before.scale);

		camera.dispose();
	});
});

describe("fluid zoom — no wheel snap", () => {
	test("wheel scroll never snaps to a named level's exact scale — level is derived from the live scale band", () => {
		const camera = create_camera({ wheel_settle_ms: 0, animation_ms: 0 });
		camera.set_viewport({ width: 800, height: 600 });

		camera.on_wheel(wheel({ offsetX: 400, offsetY: 300, deltaY: -150 }));

		// Landed inside the "neighborhood" scale band (closer to it than to any
		// other level)...
		expect(camera.level()).toBe("neighborhood");
		// ...but the scale itself is continuous, not quantized to 0.82 exactly.
		expect(camera.transform().scale).not.toBeCloseTo(LEVEL_SCALE.neighborhood, 6);

		camera.dispose();
	});

	test("repeated small wheel ticks move the scale continuously, landing at a non-level value", () => {
		const camera = create_camera({ wheel_settle_ms: 0, animation_ms: 0 });
		camera.set_viewport({ width: 800, height: 600 });

		for (let i = 0; i < 5; i++) {
			camera.on_wheel(wheel({ offsetX: 400, offsetY: 300, deltaY: -10 }));
		}

		const scale = camera.transform().scale;
		for (const level of CAMERA_LEVELS) {
			expect(Math.abs(scale - LEVEL_SCALE[level])).toBeGreaterThan(0.001);
		}

		camera.dispose();
	});

	test("zoom_to animates instantly to the exact level scale when animation_ms is 0", () => {
		const camera = create_camera({ animation_ms: 0 });
		camera.zoom_to("detail");
		expect(camera.level()).toBe("detail");
		expect(camera.transform().scale).toBe(LEVEL_SCALE.detail);
		camera.dispose();
	});

	test("zoom_in/zoom_out step one named level at a time and clamp at the ends", () => {
		const camera = create_camera({ animation_ms: 0 });
		expect(camera.level()).toBe("map");

		camera.zoom_out();
		expect(camera.level()).toBe("map"); // already at the bottom, clamps

		camera.zoom_in();
		expect(camera.level()).toBe("neighborhood");
		camera.zoom_in();
		camera.zoom_in();
		expect(camera.level()).toBe("detail");
		camera.zoom_in();
		expect(camera.level()).toBe("detail"); // already at the top, clamps

		camera.dispose();
	});
});

describe("content-bounds clamp", () => {
	test("panning far past the content never pushes it fully out of view", () => {
		const camera = create_camera({ animation_ms: 0 });
		camera.set_viewport({ width: 800, height: 600 });
		camera.set_content_bounds({ x: 0, y: 0, w: 400, h: 300 });

		camera.on_pointer_down({ clientX: 0, clientY: 0 });
		camera.on_pointer_move({ clientX: -100_000, clientY: -100_000 });
		camera.on_pointer_up();

		const t = camera.transform();
		const right_edge = t.x + 400 * t.scale;
		const bottom_edge = t.y + 300 * t.scale;
		expect(right_edge).toBeGreaterThan(0);
		expect(bottom_edge).toBeGreaterThan(0);

		camera.dispose();
	});

	test("panning far the other way keeps the left/top edge from vanishing off-screen", () => {
		const camera = create_camera({ animation_ms: 0 });
		camera.set_viewport({ width: 800, height: 600 });
		camera.set_content_bounds({ x: 0, y: 0, w: 400, h: 300 });

		camera.on_pointer_down({ clientX: 0, clientY: 0 });
		camera.on_pointer_move({ clientX: 100_000, clientY: 100_000 });
		camera.on_pointer_up();

		const t = camera.transform();
		expect(t.x).toBeLessThan(800);
		expect(t.y).toBeLessThan(600);

		camera.dispose();
	});
});

describe("fit", () => {
	test("frames all content, centered, at the largest level that still fits", () => {
		const camera = create_camera({ animation_ms: 0 });
		camera.set_viewport({ width: 1000, height: 800 });
		camera.set_content_bounds({ x: 0, y: 0, w: 500, h: 400 });

		camera.fit();

		const t = camera.transform();
		expect(t.scale).toBe(LEVEL_SCALE[camera.level()]);
		const center_x = t.x + (0 + 250) * t.scale;
		const center_y = t.y + (0 + 200) * t.scale;
		expect(center_x).toBeCloseTo(500, 6);
		expect(center_y).toBeCloseTo(400, 6);

		camera.dispose();
	});

	test("falls back to map when content is larger than any level can fit", () => {
		const camera = create_camera({ animation_ms: 0 });
		camera.set_viewport({ width: 400, height: 300 });
		camera.set_content_bounds({ x: 0, y: 0, w: 5000, h: 4000 });

		camera.fit();

		expect(camera.level()).toBe("map");

		camera.dispose();
	});
});

describe("zoom_to without an anchor stays framed", () => {
	test("stepping through every level from fit() keeps the content-bounds center on-screen", () => {
		const camera = create_camera({ animation_ms: 0 });
		const viewport = { width: 1000, height: 800 };
		camera.set_viewport(viewport);
		camera.set_content_bounds({ x: 0, y: 0, w: 500, h: 400 });

		camera.fit();

		for (const level of CAMERA_LEVELS) {
			camera.zoom_to(level);
			const t = camera.transform();
			const center_x = t.x + 250 * t.scale;
			const center_y = t.y + 200 * t.scale;
			expect(center_x).toBeGreaterThanOrEqual(0);
			expect(center_x).toBeLessThanOrEqual(viewport.width);
			expect(center_y).toBeGreaterThanOrEqual(0);
			expect(center_y).toBeLessThanOrEqual(viewport.height);
		}

		camera.dispose();
	});

	test("a set_focus point is preferred over the content-bounds center", () => {
		const camera = create_camera({ animation_ms: 0 });
		camera.set_viewport({ width: 1000, height: 800 });
		camera.set_content_bounds({ x: 0, y: 0, w: 2000, h: 1600 });
		camera.set_focus({ x: 1800, y: 1400 });

		camera.zoom_to("detail");

		const t = camera.transform();
		const focus_x = t.x + 1800 * t.scale;
		const focus_y = t.y + 1400 * t.scale;
		expect(focus_x).toBeCloseTo(500, 6);
		expect(focus_y).toBeCloseTo(400, 6);

		camera.dispose();
	});
});

describe("map level fits the whole forest", () => {
	test("a huge project's map scale shrinks below the old fixed 0.58 to fit it all", () => {
		const camera = create_camera({ animation_ms: 0 });
		camera.set_viewport({ width: 1200, height: 800 });
		camera.set_content_bounds({ x: 0, y: 0, w: 20_000, h: 16_000 });

		camera.fit();

		expect(camera.level()).toBe("map");
		expect(camera.transform().scale).toBeLessThan(0.58);

		camera.dispose();
	});

	test("a tiny project's map scale never exceeds neighborhood", () => {
		const camera = create_camera({ animation_ms: 0 });
		camera.set_viewport({ width: 1200, height: 800 });
		camera.set_content_bounds({ x: 0, y: 0, w: 100, h: 80 });

		camera.zoom_to("map");

		expect(camera.transform().scale).toBeLessThanOrEqual(LEVEL_SCALE.neighborhood);

		camera.dispose();
	});

	/**
	 * Regression coverage for the "stuck at the placeholder scale" bug found
	 * verifying the content-sized-box phase: `onMount` calls `fit()`
	 * synchronously before the async graph fetch resolves, landing on
	 * `map_scale()`'s PLACEHOLDER default (`LEVEL_SCALE.map`, 0.58) since
	 * `bounds` is still null. Once real bounds arrive, the old
	 * `set_content_bounds` only re-CLAMPED the transform's still-placeholder
	 * scale — nothing ever re-applied the corrected fit-to-forest value, so
	 * `level()` could resolve to the wrong named level (whichever is nearest
	 * 0.58) with most of the real content off-screen. Never calling
	 * `zoom_to`/`fit` here on purpose — this exercises the AUTOMATIC snap that
	 * now happens purely from `set_content_bounds` itself, while the camera is
	 * parked at the (stale) map scale.
	 */
	test("a camera parked at the placeholder map scale automatically snaps to the real fit once bounds arrive", () => {
		const camera = create_camera({ animation_ms: 0 });
		camera.set_viewport({ width: 1200, height: 800 });
		expect(camera.transform().scale).toBe(LEVEL_SCALE.map);

		camera.set_content_bounds({ x: 0, y: 0, w: 20_000, h: 16_000 });

		expect(camera.transform().scale).toBeLessThan(LEVEL_SCALE.map);
		expect(camera.level()).toBe("map");

		camera.dispose();
	});

	test("map scale recomputes when content bounds change after the camera is created", () => {
		const camera = create_camera({ animation_ms: 0 });
		camera.set_viewport({ width: 1000, height: 800 });
		camera.set_content_bounds({ x: 0, y: 0, w: 500, h: 400 });
		camera.zoom_to("map");
		const small_scale = camera.transform().scale;

		camera.set_content_bounds({ x: 0, y: 0, w: 40_000, h: 32_000 });
		camera.zoom_to("map");
		const huge_scale = camera.transform().scale;

		expect(huge_scale).toBeLessThan(small_scale);

		camera.dispose();
	});

	/**
	 * Regression coverage: a project small enough that `map`'s uniform-fit
	 * scale (pre-cap) EXCEEDS `LEVEL_SCALE.neighborhood` used to clamp to
	 * EXACTLY that value — a tie that made `map` and `neighborhood`
	 * indistinguishable BY SCALE ALONE. Since `level()` is a pure function of
	 * the live scale, whichever level the user actually clicked, only ONE of
	 * the two could ever be reported (no tie-break direction fixes this — both
	 * `zoom_to` calls animate to the literal same number). `compute_map_scale`
	 * now caps strictly BELOW neighborhood (`MAP_SCALE_CAP_FACTOR`) so this
	 * degenerate case can't occur: clicking either level always resolves to
	 * that level.
	 */
	test("a project small enough to exceed neighborhood's scale caps strictly below it — map and neighborhood stay independently reachable", () => {
		const camera = create_camera({ animation_ms: 0 });
		camera.set_viewport({ width: 1200, height: 800 });
		// Chosen so `compute_map_scale`'s uniform-fit comfortably exceeds
		// `LEVEL_SCALE.neighborhood` (0.82) before the cap is applied.
		camera.set_content_bounds({ x: 0, y: 0, w: 50, h: 40 });

		camera.zoom_to("map");
		expect(camera.transform().scale).toBeLessThan(LEVEL_SCALE.neighborhood);
		expect(camera.level()).toBe("map");

		camera.zoom_to("neighborhood");
		expect(camera.transform().scale).toBe(LEVEL_SCALE.neighborhood);
		expect(camera.level()).toBe("neighborhood");

		camera.dispose();
	});
});

describe("re-fit until the user navigates", () => {
	test("a bounds change re-fits while the user hasn't moved the camera", () => {
		const camera = create_camera({ animation_ms: 0 });
		camera.set_viewport({ width: 1000, height: 800 });
		camera.set_content_bounds({ x: 0, y: 0, w: 500, h: 400 });
		camera.fit();

		camera.set_content_bounds({ x: 0, y: 0, w: 20_000, h: 16_000 });

		expect(camera.level()).toBe("map");
		const t = camera.transform();
		expect(t.x + 10_000 * t.scale).toBeCloseTo(500, 6);
		expect(t.y + 8_000 * t.scale).toBeCloseTo(400, 6);

		camera.dispose();
	});

	test("a viewport change re-fits while the user hasn't moved the camera", () => {
		const camera = create_camera({ animation_ms: 0 });
		camera.set_content_bounds({ x: 0, y: 0, w: 20_000, h: 16_000 });
		camera.set_viewport({ width: 1200, height: 800 });

		const t = camera.transform();
		expect(t.scale).toBeLessThan(LEVEL_SCALE.map);
		expect(t.x + 10_000 * t.scale).toBeCloseTo(600, 6);

		camera.dispose();
	});

	test("after a user pan, a bounds change only clamps — never re-fits", () => {
		const camera = create_camera({ animation_ms: 0 });
		camera.set_viewport({ width: 1000, height: 800 });
		camera.set_content_bounds({ x: 0, y: 0, w: 500, h: 400 });
		camera.fit();
		camera.on_pointer_down({ clientX: 0, clientY: 0 });
		camera.on_pointer_move({ clientX: 30, clientY: 20 });
		camera.on_pointer_up();
		const moved = camera.transform();

		camera.set_content_bounds({ x: 0, y: 0, w: 500, h: 400 });

		expect(camera.transform()).toEqual(moved);

		camera.dispose();
	});

	test("zoom_to counts as user navigation; fit() hands control back", () => {
		const camera = create_camera({ animation_ms: 0 });
		camera.set_viewport({ width: 1000, height: 800 });
		camera.set_content_bounds({ x: 0, y: 0, w: 500, h: 400 });
		camera.zoom_to("detail");

		camera.set_content_bounds({ x: 0, y: 0, w: 20_000, h: 16_000 });
		expect(camera.level()).toBe("detail");

		camera.fit();
		camera.set_content_bounds({ x: 0, y: 0, w: 40_000, h: 32_000 });
		expect(camera.level()).toBe("map");

		camera.dispose();
	});
});

describe("is_moving", () => {
	test("true while dragging, false once released", () => {
		const camera = create_camera({ animation_ms: 0 });
		expect(camera.is_moving()).toBe(false);
		camera.on_pointer_down({ clientX: 0, clientY: 0 });
		expect(camera.is_moving()).toBe(true);
		camera.on_pointer_move({ clientX: 10, clientY: 10 });
		expect(camera.is_moving()).toBe(true);
		camera.on_pointer_up();
		expect(camera.is_moving()).toBe(false);
		camera.dispose();
	});
});

describe("handle_key", () => {
	test("0 fits, +/- step levels, arrows pan", () => {
		const camera = create_camera({ animation_ms: 0 });
		camera.set_viewport({ width: 800, height: 600 });

		camera.handle_key({ key: "+" });
		expect(camera.level()).toBe("neighborhood");

		camera.handle_key({ key: "-" });
		expect(camera.level()).toBe("map");

		const before = camera.transform();
		camera.handle_key({ key: "ArrowRight" });
		expect(camera.transform().x).toBeLessThan(before.x);

		camera.set_content_bounds({ x: 0, y: 0, w: 200, h: 150 });
		camera.handle_key({ key: "0" });
		expect(camera.transform().scale).toBe(LEVEL_SCALE[camera.level()]);

		camera.dispose();
	});
});
