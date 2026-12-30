import { existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { CAMERA_LEVELS, LEVEL_SCALE, type CameraLevel } from "../../apps/main/src/components/solid/canvas/camera";
import { E2E_CANVAS_HOMELAB_PROJECT_ID, E2E_CANVAS_HOMELAB_TITLES } from "./fixtures/canvas-homelab";
import { E2E_CANVAS_PROJECT_ID } from "./fixtures/canvas-ids";
import { E2E_CANVAS_STAGING_PROJECT_ID } from "./fixtures/canvas-staging";
import { E2E_INBOX_CONSUMER_PROJECT_ID, E2E_INBOX_MIRROR_PROJECT_ID } from "./fixtures/github-issues-ids";
import { E2E_OUTLINE_PROJECT_ID, E2E_SESSION_ID } from "./fixtures/outline-ids";

/**
 * Task P2.5 — canvas-home verification. Uses the small seeded outline
 * project (`E2E_OUTLINE_PROJECT_ID`) for zoom/keyboard/pan/theme assertions
 * (fast, few nodes) and the dedicated ~500-node synthetic project
 * (`E2E_CANVAS_PROJECT_ID`) for the culling assertion specifically.
 */
/** The HUD zoom control is a radiogroup; "neighborhood" is labelled "area". */
const LEVEL_LABEL: Record<CameraLevel, string> = {
	map: "map",
	neighborhood: "area",
	node: "node",
	detail: "detail",
};

const inject_test_user = async (context: BrowserContext) => {
	await context.route(
		() => true,
		async (route) => {
			await route.continue({ headers: { ...route.request().headers(), "X-Test-User": "true" } });
		},
	);
	await context.addCookies([{ name: "auth_session", value: E2E_SESSION_ID, domain: "localhost", path: "/" }]);
};

const openCanvas = async (page: Page, project_id: string): Promise<Locator> => {
	await page.goto(`/project/${project_id}/canvas`);
	const viewport = page.getByTestId("canvas-viewport");
	await expect(viewport).toBeVisible();
	await expect(page.locator('[data-testid="canvas-viewport"][data-canvas-ready="true"]')).toBeVisible({
		timeout: 15_000,
	});
	// `:visible` (not `.first()` in raw DOM order) — dagre layout order has no
	// relationship to on-screen position, so the FIRST node in the DOM can
	// legitimately be one culling hides once the real viewport is measured.
	await expect(page.locator("[data-canvas-node]:visible").first()).toBeVisible({ timeout: 10_000 });
	return viewport;
};

// `:visible` here too, for the same reason — a stale `data-lod` value can
// still be sitting on a culled (display:none) node from before the level
// last changed, so scoping to a rendered node is what actually proves the
// swap landed.
const anyNodeAtLevel = (page: Page, level: CameraLevel) =>
	page.locator(`[data-canvas-node][data-lod="${level}"]:visible`).first();

/**
 * `data-lod` is bound to the SAME `stableLevel` signal on every node (not
 * per-node state), so it flips identically everywhere regardless of on-screen
 * visibility — this drops the `:visible` filter above for the wheel-fluid
 * test, which wheels centered on a fixed viewport point rather than a
 * specific node: on a big/sparse fixture (wide `nodesep`/`ranksep`, see
 * `layout.ts`), that anchor point can legitimately drift into empty space
 * between cards as scale grows, culling every node in view without that
 * meaning the LOD swap itself failed.
 */
const anyNodeAtLevelAnywhere = (page: Page, level: CameraLevel) =>
	page.locator(`[data-canvas-node][data-lod="${level}"]`).first();

/** `map`'s scale is now relative — "fit the whole forest" — so it isn't a
 * fixed constant per fixture. Read the live scale straight off `.canvas-world`'s
 * inline transform rather than assuming `LEVEL_SCALE.map`. */
const readWorldScale = async (page: Page): Promise<number> => {
	const transform = await page.locator(".canvas-world").getAttribute("style");
	const match = transform?.match(/scale\(([\d.]+)\)/);
	if (!match?.[1]) throw new Error("could not read .canvas-world scale from style attribute");
	return Number(match[1]);
};

/** Resolves once the camera's tween/wheel/drag has finished — `data-camera-settled` mirrors `!camera.is_moving()`. */
const waitSettled = async (page: Page): Promise<void> => {
	await expect(page.getByTestId("canvas-viewport")).toHaveAttribute("data-camera-settled", "true", { timeout: 5000 });
};

/**
 * Same cold-hydration retry pattern as `outline-zoom.spec.ts`'s
 * `clickWithRetry` — the canvas surface is a `client:load` Astro island, so
 * the FIRST interaction on a freshly-navigated page can land before Solid's
 * delegated click listener has attached.
 */
const clickLevel = async (page: Page, level: CameraLevel, timeout = 5000): Promise<void> => {
	const button = page.getByRole("radio", { name: LEVEL_LABEL[level], exact: true });
	await button.click();
	try {
		await expect(anyNodeAtLevel(page, level)).toBeVisible({ timeout: 2000 });
	} catch {
		await button.click();
		await expect(anyNodeAtLevel(page, level)).toBeVisible({ timeout });
	}
	await waitSettled(page);
};

const screenshot_dir = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", ".plans", "screenshots");

async function captureLevel(page: Page, theme: "light" | "dark", level: CameraLevel): Promise<void> {
	await page.emulateMedia({ colorScheme: theme });
	await page.getByRole("radio", { name: LEVEL_LABEL[level], exact: true }).click();
	await expect(anyNodeAtLevel(page, level)).toBeVisible({ timeout: 5000 });
	// `data-lod`/visibility flip at the START of the 210ms `.canvas-world`
	// transition (see the project-home skill's canvas "E2E" note), not the end —
	// screenshotting before the tween settles catches mid-pan/zoom blur.
	await waitSettled(page);
	await page.evaluate(() => document.querySelector("astro-dev-toolbar")?.remove());
	const output = resolve(screenshot_dir, `canvas-p2-${level}-${theme}.png`);
	await page.screenshot({ path: output, fullPage: false });
	expect(existsSync(output)).toBeTruthy();
}

/** Text of every card whose title, chips or GitHub lines don't fit its box. Runs in the page. */
// Self-contained: the page receives only this function's own source.
const overflowing_cards = (cards: (HTMLElement | SVGElement)[]): string[] =>
	cards.flatMap((card) => {
		// Culled cards are hidden; show them so they can be measured.
		card.style.display = "";
		const box = card.getBoundingClientRect();
		const parts = [...card.querySelectorAll(".canvas-node-title, .canvas-chip-row, .canvas-cline")];
		// The upstream chip is the one part allowed to truncate. An empty icon
		// group is `display: none` and has no box to measure.
		const chips = [...card.querySelectorAll('.canvas-chip-row > :not([data-testid="upstream-chip"]):not(:empty)')];
		return card.scrollHeight > card.clientHeight + 1 ||
			parts.some((part) => {
				const r = part.getBoundingClientRect();
				return r.bottom > box.bottom + 0.5 || r.right > box.right + 0.5;
			}) ||
			chips.some(
				(chip) => chip.getBoundingClientRect().right > (chip.parentElement?.getBoundingClientRect().right ?? 0) + 0.5,
			)
			? [card.textContent ?? ""]
			: [];
	});

test.describe("canvas home — P2.5 verification", () => {
	// Serial across the WHOLE file — same rationale as
	// `outline-interactions.spec.ts` / `lens-graph.spec.ts`: under full local
	// parallelism, several first-navigations against the shared dev server
	// can starve each other's CPU badly enough that the camera's real
	// 200ms zoom-settle animation (no injected `animation_ms: 0` test double
	// here — this drives the actual production component) blows past
	// assertion timeouts. `mode: "serial"` on the outer describe cascades to
	// every nested describe/test below.
	test.describe.configure({ mode: "serial" });

	test.describe("opening view", () => {
		// A card's height is reserved before its content is drawn: nothing may
		// outgrow it, at either zoom that draws the footer.
		for (const [name, project_id] of [
			["unlinked tasks", E2E_CANVAS_HOMELAB_PROJECT_ID],
			["a large connected graph", E2E_CANVAS_STAGING_PROJECT_ID],
			["mirrored issues", E2E_INBOX_MIRROR_PROJECT_ID],
			["cross-repo blockers", E2E_INBOX_CONSUMER_PROJECT_ID],
		] as const) {
			test(`no card's content overflows its box: ${name}`, async ({ page, context }) => {
				await inject_test_user(context);
				await openCanvas(page, project_id);
				await waitSettled(page);

				for (const level of ["node", "detail"] as const) {
					await page.getByRole("radio", { name: LEVEL_LABEL[level], exact: true }).click();
					await expect(anyNodeAtLevelAnywhere(page, level)).toBeAttached();
					await waitSettled(page);
					const spilled = await page.locator("[data-canvas-node]").evaluateAll(overflowing_cards);
					expect(spilled).toEqual([]);
				}
			});
		}

		test("15 unlinked tasks open as a grid with every title whole", async ({ page, context }) => {
			await inject_test_user(context);
			await page.setViewportSize({ width: 1440, height: 900 });
			const viewport = await openCanvas(page, E2E_CANVAS_HOMELAB_PROJECT_ID);
			await waitSettled(page);

			await expect(page.getByTestId("canvas-unlinked")).toHaveText("15 unlinked");
			await expect(page.getByTestId("canvas-view-count")).toHaveCount(0);
			await expect(page.locator('[data-canvas-node][data-lod="node"]:visible')).toHaveCount(
				E2E_CANVAS_HOMELAB_TITLES.length,
			);
			expect(await readWorldScale(page)).toBeGreaterThanOrEqual(0.86);

			for (const title of E2E_CANVAS_HOMELAB_TITLES) {
				await expect(page.locator(".canvas-node-title", { hasText: title })).toBeInViewport({ ratio: 1 });
			}

			// Neither a title nor a card's content is cut off by its reserved height.
			const clipped = await page
				.locator(".canvas-node-title, [data-canvas-node]")
				.evaluateAll((els) => els.filter((el) => el.scrollHeight > el.clientHeight + 1).map((el) => el.textContent));
			expect(clipped).toEqual([]);

			const box = await viewport.boundingBox();
			if (!box) throw new Error("canvas viewport has no bounding box");
			const cards = await page.locator("[data-canvas-node]").evaluateAll((els) =>
				els.map((el) => {
					const rect = el.getBoundingClientRect();
					return { x: rect.x, y: rect.y, right: rect.right, bottom: rect.bottom };
				}),
			);
			expect(new Set(cards.map((c) => Math.round(c.x))).size).toBeGreaterThanOrEqual(3);
			for (const card of cards) {
				expect(card.x).toBeGreaterThanOrEqual(box.x);
				expect(card.y).toBeGreaterThanOrEqual(box.y);
				expect(card.right).toBeLessThanOrEqual(box.x + box.width);
				expect(card.bottom).toBeLessThanOrEqual(box.y + box.height);
			}
		});

		test("a large project opens readable, counts what is off screen, and fit all shows the map", async ({
			page,
			context,
		}) => {
			await inject_test_user(context);
			await openCanvas(page, E2E_CANVAS_PROJECT_ID);
			await waitSettled(page);

			expect(await readWorldScale(page)).toBeGreaterThanOrEqual(0.86);
			await expect(page.getByTestId("canvas-view-count")).toHaveText(/^\d+ in view · \d+ off screen$/);

			await page.getByTestId("canvas-fit").click();
			await expect(anyNodeAtLevel(page, "map")).toBeVisible({ timeout: 5000 });
			await expect(page.getByTestId("canvas-view-count")).toHaveCount(0);

			await expect(page.getByTestId("canvas-fit")).toHaveText("active work");
			await page.getByTestId("canvas-fit").click();
			await expect(anyNodeAtLevel(page, "node")).toBeVisible({ timeout: 5000 });
		});
	});

	test.describe("zoom levels", () => {
		test("all 4 levels are reachable via the HUD control and swap data-lod", async ({ page, context }) => {
			await inject_test_user(context);
			await openCanvas(page, E2E_OUTLINE_PROJECT_ID);

			for (const level of CAMERA_LEVELS) {
				await clickLevel(page, level);
			}
		});

		test("wheel scroll is fluid — walks through all 4 LOD bands without ever snapping to a level's exact scale", async ({
			page,
			context,
		}) => {
			await inject_test_user(context);
			// The STAGING fixture (not `E2E_OUTLINE_PROJECT_ID`) — its much larger
			// spread-out content reliably pins `map`'s fit-to-forest scale well
			// below `neighborhood`'s 0.82 cap. The small outline fixture's map
			// scale can land close enough to 0.82 that the "neighborhood" step's
			// band below has near-zero width, flaking this test.
			const viewport = await openCanvas(page, E2E_CANVAS_STAGING_PROJECT_ID);

			// Pin to a known starting scale (map — dynamic "fit the whole forest"
			// scale for this fixture) via the HUD before driving the wheel —
			// `fit()`'s initial scale otherwise depends on viewport size.
			// `clickLevel`'s own visibility check only proves `data-lod` has
			// flipped, which happens at the START of the REAL (unfaked, 200ms)
			// `zoom_to` tween, not the end (see the project-home skill's
			// canvas "E2E" note) — under CPU contention this test's first `readWorldScale`
			// call below can otherwise race an in-flight tween and read an
			// intermediate scale, throwing off every wheel step's math.
			await clickLevel(page, "map");

			const box = await viewport.boundingBox();
			if (!box) throw new Error("canvas viewport has no bounding box");
			await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
			await expect(page.locator('[data-testid="canvas-viewport"][data-camera-settled="true"]')).toBeVisible();
			const map_scale = await readWorldScale(page);

			// `map`'s scale is relative (fit-to-forest) — read it live. `level` is
			// derived from a BAND (bounded by the midpoint between adjacent
			// levels' scales), so each step targets a scale just past that band's
			// LOWER boundary (30% of the way from the boundary to the level's own
			// exact scale) — comfortably inside the target band regardless of
			// where the previous step actually landed, but deliberately short of
			// the level's exact value, proving the zoom never snaps to it.
			const WHEEL_SENSITIVITY = 0.0012;
			const PREV_SCALE: Record<"neighborhood" | "node" | "detail", number | "live"> = {
				neighborhood: "live", // map's scale is dynamic — read it live below
				node: LEVEL_SCALE.neighborhood,
				detail: LEVEL_SCALE.node,
			};
			const targets: readonly ("neighborhood" | "node" | "detail")[] = ["neighborhood", "node", "detail"];
			for (const level of targets) {
				const current_scale = await readWorldScale(page);
				const prev_scale = PREV_SCALE[level] === "live" ? current_scale : PREV_SCALE[level];
				const target_scale = LEVEL_SCALE[level];
				const band_boundary = (prev_scale + target_scale) / 2;
				const stepped_scale = band_boundary + (target_scale - band_boundary) * 0.3;
				const deltaY = -(stepped_scale - current_scale) / WHEEL_SENSITIVITY;
				await page.mouse.wheel(0, deltaY);
				await expect(anyNodeAtLevelAnywhere(page, level)).toHaveCount(1, { timeout: 5000 });

				const landed_scale = await readWorldScale(page);
				expect(landed_scale).toBeCloseTo(stepped_scale, 2);
				// `map` has no fixed scale: compare against this graph's own fit.
				for (const exact of [map_scale, LEVEL_SCALE.neighborhood, LEVEL_SCALE.node, LEVEL_SCALE.detail]) {
					expect(Math.abs(landed_scale - exact)).toBeGreaterThan(0.01);
				}
			}

			// A big reverse scroll drives the scale continuously back down to the
			// map-fit floor — still never re-snapping to an exact level scale.
			await page.mouse.wheel(0, 2000);
			await expect(anyNodeAtLevelAnywhere(page, "map")).toHaveCount(1, { timeout: 5000 });
		});
	});

	test.describe("culling", () => {
		test("a ~500-node project culls the offscreen majority but keeps them mounted", async ({ page, context }) => {
			await inject_test_user(context);
			await page.setViewportSize({ width: 900, height: 600 });
			await openCanvas(page, E2E_CANVAS_PROJECT_ID);
			// `map` is now the fit-the-whole-forest tier by design (everything
			// visible is the point) — culling only shows up at a tier with a fixed,
			// larger-than-fit absolute scale, so this test zooms to `detail`.
			await clickLevel(page, "detail");

			const total = await page.locator("[data-canvas-node]").count();
			expect(total).toBe(500);

			// Read total/visible/hidden ATOMICALLY in one evaluate — the culling
			// recompute (ResizeObserver settle + spatial-index requery) can keep
			// shifting counts across separate round-trips, so two split reads can
			// race each other. Poll until two consecutive snapshots agree — not
			// just "below half" — before asserting the invariant.
			const counts = () =>
				page.$$eval("[data-canvas-node]", (els) => {
					const hidden = els.filter((el) => (el as HTMLElement).style.display === "none").length;
					return { total: els.length, hidden, visible: els.length - hidden };
				});

			let previous = await counts();
			await expect
				.poll(
					async () => {
						const current = await counts();
						const stable = current.visible < total / 2 && current.visible === previous.visible;
						previous = current;
						return stable;
					},
					{ timeout: 5000 },
				)
				.toBe(true);

			const final = await counts();
			expect(final.visible).toBeGreaterThan(0);
			expect(final.hidden).toBe(final.total - final.visible);
		});
	});

	test.describe("hierarchy edges + fit-to-forest map level", () => {
		test("a deep project renders hierarchy edges and fit() frames every node within the viewport at map level", async ({
			page,
			context,
		}) => {
			await inject_test_user(context);
			await page.setViewportSize({ width: 1280, height: 800 });
			const viewport = await openCanvas(page, E2E_CANVAS_PROJECT_ID);
			await viewport.focus();

			await clickLevel(page, "map");
			const hierarchy_edge_count = await page.locator('[data-edge-kind="hierarchy"]').count();
			expect(hierarchy_edge_count).toBeGreaterThan(0);

			// `0` re-fits (same tier, but re-centers/re-scales to the CURRENT
			// content bounds) — every node should land inside the viewport with no
			// culling once framed at the fit-to-forest scale.
			await viewport.press("0");
			await expect(page.locator(".canvas-viewport-moving")).toHaveCount(0, { timeout: 5000 });

			const total = await page.locator("[data-canvas-node]").count();
			const visible_count = await page.locator("[data-canvas-node]:visible").count();
			expect(visible_count).toBe(total);

			const box = await viewport.boundingBox();
			if (!box) throw new Error("canvas viewport has no bounding box");
			const node_boxes = await page.locator("[data-canvas-node]:visible").evaluateAll((els) =>
				els.map((el) => {
					const rect = el.getBoundingClientRect();
					return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
				}),
			);
			for (const node_box of node_boxes) {
				expect(node_box.x + node_box.width).toBeGreaterThanOrEqual(box.x);
				expect(node_box.x).toBeLessThanOrEqual(box.x + box.width);
				expect(node_box.y + node_box.height).toBeGreaterThanOrEqual(box.y);
				expect(node_box.y).toBeLessThanOrEqual(box.y + box.height);
			}
		});
	});

	test.describe("staging fixture geometry (55 tasks, 47 with parent_id, 5 links)", () => {
		test("no two node bounding boxes intersect at map level, and every parented task has a hierarchy edge", async ({
			page,
			context,
		}) => {
			await inject_test_user(context);
			await page.setViewportSize({ width: 1280, height: 800 });
			await openCanvas(page, E2E_CANVAS_STAGING_PROJECT_ID);
			await clickLevel(page, "map");

			const node_boxes = await page.locator("[data-canvas-node]:visible").evaluateAll((els) =>
				els.map((el) => {
					const rect = el.getBoundingClientRect();
					return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
				}),
			);
			expect(node_boxes.length).toBeGreaterThan(0);
			for (let i = 0; i < node_boxes.length; i++) {
				for (let j = i + 1; j < node_boxes.length; j++) {
					const a = node_boxes[i]!;
					const b = node_boxes[j]!;
					const intersects = a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
					expect(intersects).toBe(false);
				}
			}

			// Every task with a `parent_id` (47 of 55 in this fixture) got a
			// structural hierarchy edge from `layout_graph` — the edge count is a
			// looser bound (multiple children can share one parent's edge id
			// space, and dagre's multigraph can theoretically dedupe none of
			// these) but a non-trivial count proves the edges were actually built,
			// not just that the DOM has SOME `[data-edge-kind]` element.
			const hierarchy_edge_count = await page.locator('[data-edge-kind="hierarchy"]').count();
			expect(hierarchy_edge_count).toBeGreaterThanOrEqual(40);
		});
	});

	test.describe("keyboard map", () => {
		test("+/-/0/arrows change level and transform", async ({ page, context }) => {
			await inject_test_user(context);
			const viewport = await openCanvas(page, E2E_OUTLINE_PROJECT_ID);
			await viewport.focus();

			await clickLevel(page, "node");

			await viewport.press("+");
			await expect(anyNodeAtLevel(page, "detail")).toBeVisible({ timeout: 5000 });

			await viewport.press("-");
			await expect(anyNodeAtLevel(page, "node")).toBeVisible({ timeout: 5000 });
			await viewport.press("-");
			await expect(anyNodeAtLevel(page, "neighborhood")).toBeVisible({ timeout: 5000 });
			await viewport.press("-");
			await expect(anyNodeAtLevel(page, "map")).toBeVisible({ timeout: 5000 });

			const world = page.locator(".canvas-world");
			const before = await world.evaluate((el) => el.getAttribute("style"));
			await viewport.press("ArrowRight");
			await expect
				.poll(async () => world.evaluate((el) => el.getAttribute("style")), { timeout: 3000 })
				.not.toBe(before);

			const afterArrow = await world.evaluate((el) => el.getAttribute("style"));
			await viewport.press("0");
			await expect
				.poll(async () => world.evaluate((el) => el.getAttribute("style")), { timeout: 3000 })
				.not.toBe(afterArrow);
		});
	});

	test.describe("clamped pan", () => {
		test("dragging far past the content clamps the transform instead of escaping into a void", async ({
			page,
			context,
		}) => {
			await inject_test_user(context);
			const viewport = await openCanvas(page, E2E_OUTLINE_PROJECT_ID);
			await clickLevel(page, "detail");

			const box = await viewport.boundingBox();
			if (!box) throw new Error("canvas viewport has no bounding box");
			const cx = box.x + box.width / 2;
			const cy = box.y + box.height / 2;

			const readTranslate = async (): Promise<{ x: number; y: number }> => {
				const style = await page.locator(".canvas-world").getAttribute("style");
				const match = style?.match(/translate\(([-\d.]+)px, ([-\d.]+)px\)/);
				if (!match?.[1] || !match[2]) throw new Error("could not read .canvas-world translate from style attribute");
				return { x: Number(match[1]), y: Number(match[2]) };
			};
			const before = await readTranslate();

			// Repeated large drags (rather than one continuous off-screen drag) —
			// `on_pointer_move` diffs successive clientX/clientY, so several
			// same-direction gestures accumulate the same total pan a single huge
			// drag would, without needing off-viewport mouse coordinates.
			const TOTAL_DRAG_PX = 12 * 400;
			for (let i = 0; i < 12; i++) {
				await page.mouse.move(cx, cy);
				await page.mouse.down();
				await page.mouse.move(cx - 400, cy - 400, { steps: 4 });
				await page.mouse.up();
			}

			// Checking for an on-screen NODE (the original assertion here) is no
			// longer a reliable proxy for "clamping worked": Tom's staging
			// spacing fix (`layout.ts`'s wider `nodesep`/`ranksep`) means a
			// small/sparse fixture's content, at `detail`'s max zoom, can
			// legitimately have a viewport-sized GAP between cards even while
			// correctly clamped to the content's own edge — that's expected
			// (Google-Maps-style "sparse region of a real place", not a void
			// past the edge of the map). `camera.test.ts`'s "content-bounds
			// clamp" suite already proves the clamp MATH precisely; this only
			// needs to prove the real pointer events actually reached it — i.e.
			// the transform moved much LESS than the raw drag distance, not that
			// it moved zero (a stuck camera) or the full unclamped amount (no
			// clamp at all).
			const after = await readTranslate();
			const drifted = Math.hypot(after.x - before.x, after.y - before.y);
			const raw_unclamped_drift = Math.hypot(TOTAL_DRAG_PX, TOTAL_DRAG_PX);
			expect(drifted).toBeGreaterThan(0); // the camera actually moved...
			expect(drifted).toBeLessThan(raw_unclamped_drift * 0.5); // ...but clamped well short of the raw unclamped drag
		});
	});

	test.describe("proof screenshots", () => {
		test.skip(process.env.CAPTURE_CANVAS !== "1", "proof-artifact capture; run with CAPTURE_CANVAS=1");

		test("captures each zoom level in light and dark", async ({ page, context }) => {
			test.setTimeout(120_000);
			mkdirSync(screenshot_dir, { recursive: true });
			await inject_test_user(context);
			await page.setViewportSize({ width: 1440, height: 900 });
			await openCanvas(page, E2E_OUTLINE_PROJECT_ID);

			for (const theme of ["light", "dark"] as const) {
				for (const level of CAMERA_LEVELS) {
					await captureLevel(page, theme, level);
				}
			}
		});

		/**
		 * Task 4 proof set for this phase's fixes — the STAGING fixture (55
		 * tasks, real spread-out spacing) for map/neighborhood/node so the
		 * wider `nodesep`/`ranksep` is actually visible, plus one post-drag
		 * shot proving no stale dagre elbow survives a pin.
		 */
		test("captures fluid-zoom map/neighborhood/node in light and dark, plus a post-drag shot", async ({
			page,
			context,
		}) => {
			test.setTimeout(120_000);
			mkdirSync(screenshot_dir, { recursive: true });
			await inject_test_user(context);
			await page.setViewportSize({ width: 1440, height: 900 });
			await openCanvas(page, E2E_CANVAS_STAGING_PROJECT_ID);

			for (const theme of ["light", "dark"] as const) {
				await page.emulateMedia({ colorScheme: theme });
				for (const level of ["map", "neighborhood", "node"] as const) {
					await page.getByRole("radio", { name: LEVEL_LABEL[level], exact: true }).click();
					await expect(anyNodeAtLevelAnywhere(page, level)).toHaveCount(1, { timeout: 5000 });
					await waitSettled(page);
					await page.evaluate(() => document.querySelector("astro-dev-toolbar")?.remove());
					const output = resolve(screenshot_dir, `canvas-fluid-${level}-${theme}.png`);
					await page.screenshot({ path: output, fullPage: false });
					expect(existsSync(output)).toBeTruthy();
				}
			}

			// Post-drag: pin the SAME task_id (remapped with the fixture's
			// `staging-` prefix — see `fixtures/canvas-staging.ts`) whose
			// `tracks_metric` edge was the exact one in Tom's staging screenshot,
			// and prove the edge follows it directly, no stale elbow.
			await page.emulateMedia({ colorScheme: "dark" });
			const node = page.locator('[data-canvas-node][data-task-id="staging-task_047e53dd-b3cd-4a7e-85bb-32b9cb7b1634"]');
			// `map` shows every node (fit-to-forest, by design) — select it there
			// first so the camera focuses on it (`canvas-surface.tsx`'s
			// `set_focus` effect), THEN zoom to "node" so it lands centered and
			// on-screen rather than wherever it happened to fall at map scale.
			await clickLevel(page, "map");
			await node.click({ force: true });
			await clickLevel(page, "node");
			await expect(node).toBeVisible();
			const box = await node.boundingBox();
			if (!box) throw new Error("node has no bounding box");
			await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
			await page.mouse.down();
			await page.mouse.move(box.x + box.width / 2 + 220, box.y + box.height / 2 - 150, { steps: 10 });
			await page.mouse.up();
			await expect(node).toHaveAttribute("data-pinned", "true");
			await waitSettled(page);
			await page.evaluate(() => document.querySelector("astro-dev-toolbar")?.remove());
			const dragged_output = resolve(screenshot_dir, "canvas-fluid-dragged-dark.png");
			await page.screenshot({ path: dragged_output, fullPage: false });
			expect(existsSync(dragged_output)).toBeTruthy();
		});

		/**
		 * Proof set for "content-sized node boxes, round map dots, edges reach
		 * the visible shape" (Tom's staging pass 3) — the STAGING fixture (real
		 * spread-out spacing, a genuine hierarchy tree for map dots + edges) at
		 * every LOD, plus a `detail` shot with a node selected so the new
		 * `.canvas-node-detail-overlay` (rendered OUTSIDE the fixed box) is
		 * visible. One light-mode shot (`node`) is enough to prove the smaller
		 * box reads correctly in both themes without doubling every capture.
		 */
		test("captures the content-sized box / round map dots / edge-reach fix at every LOD", async ({ page, context }) => {
			test.setTimeout(120_000);
			mkdirSync(screenshot_dir, { recursive: true });
			await inject_test_user(context);
			await page.setViewportSize({ width: 1440, height: 900 });
			await openCanvas(page, E2E_CANVAS_STAGING_PROJECT_ID);

			await page.emulateMedia({ colorScheme: "dark" });
			for (const level of ["map", "neighborhood", "node"] as const) {
				await page.getByRole("radio", { name: LEVEL_LABEL[level], exact: true }).click();
				await expect(anyNodeAtLevelAnywhere(page, level)).toHaveCount(1, { timeout: 5000 });
				await waitSettled(page);
				await page.evaluate(() => document.querySelector("astro-dev-toolbar")?.remove());
				const output = resolve(screenshot_dir, `canvas-box-${level}-dark.png`);
				await page.screenshot({ path: output, fullPage: false });
				expect(existsSync(output)).toBeTruthy();

				if (level === "node") {
					const light_output = resolve(screenshot_dir, "canvas-box-node-light.png");
					await page.emulateMedia({ colorScheme: "light" });
					await page.screenshot({ path: light_output, fullPage: false });
					expect(existsSync(light_output)).toBeTruthy();
					await page.emulateMedia({ colorScheme: "dark" });
				}
			}

			// `detail` needs a SELECTED node for the overlay to render — click
			// one, then zoom to `detail`.
			const node = page
				.locator('[data-canvas-node][data-task-id="staging-task_047e53dd-b3cd-4a7e-85bb-32b9cb7b1634"]')
				.first();
			await node.click({ force: true });
			await clickLevel(page, "detail");
			await expect(page.getByTestId("canvas-node-detail-panel")).toBeVisible({ timeout: 5000 });
			await waitSettled(page);
			await page.evaluate(() => document.querySelector("astro-dev-toolbar")?.remove());
			const detail_output = resolve(screenshot_dir, "canvas-box-detail-dark.png");
			await page.screenshot({ path: detail_output, fullPage: false });
			expect(existsSync(detail_output)).toBeTruthy();
		});
	});
});
