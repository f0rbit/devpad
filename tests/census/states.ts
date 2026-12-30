/**
 * Interaction-state shots for the census (ui-system task 3.0).
 *
 * Each state starts from one crawled page (matched by template + context
 * name + variant, never by slug, so fixture ids can change freely), optionally
 * adds a query (URL-selected states such as tabs), then drives the page into
 * the state. It produces an extra shot
 *
 *   <app>__<route-slug>__state-<name>__<theme>[__mobile].png
 *
 * `act` resolves only once the state is visibly rendered and throws
 * otherwise — a state that never appears is a failed shot, never a silent
 * copy of the base page. Waits are on real readiness signals (testids,
 * `data-canvas-ready`, `data-camera-settled`), never sleeps.
 */
import type { Locator, Page } from "playwright";
import { E2E_CANVAS_STAGING_PROJECT_ID } from "../e2e/fixtures/canvas-staging";
import { E2E_OUTLINE_PROJECT_ID, E2E_TASK_CHILD_1_DESCRIPTION, E2E_TASK_CHILD_2 } from "../e2e/fixtures/outline-ids";
import { E2E_TASK_MIRROR_OPEN } from "../e2e/fixtures/github-issues-ids";
import {
	type AppName,
	canvas_context_name,
	IMPORT_REPO,
	NO_APP_SESSION_COOKIE_VALUE,
	NO_GITHUB_SESSION_COOKIE_VALUE,
	NO_INSTALLATIONS_SESSION_COOKIE_VALUE,
	PROJECT_HOME,
	RUN_ROUTE,
	SESSION_COOKIE_NAME,
	UNCONFIGURED_ORIGIN,
} from "../render/routes";

export type StateTarget = {
	app: AppName;
	template: string;
	/** Context name (`contexts_for`); omitted = any context that planned the template. */
	context?: string;
	/** `VARIANTS` suffix of the base path; default `""` (the bare path). */
	variant?: string;
};

export type CensusState = {
	/** `state-<name>` in the shot key. */
	name: string;
	on: StateTarget;
	/** Merged into the base URL's query (URL-selected states). */
	query?: Readonly<Record<string, string>>;
	/** The mobile UA renders a different surface (the project home serves the outline). */
	desktop_only?: boolean;
	/** Clip to the viewport even without `--crop`: overlays (a full-page shot scrims only part of the page) and states atop a long page. */
	viewport?: boolean;
	act?: (page: Page) => Promise<void>;
};

const STATE_TIMEOUT_MS = 10_000;
const RETRY_CHECK_MS = 3_000;

const visible = (locator: Locator, timeout = STATE_TIMEOUT_MS): Promise<void> =>
	locator.first().waitFor({ state: "visible", timeout });

/**
 * The first interaction on a `client:load` island can land before Solid
 * attaches its delegated listeners (testing-harness skill, outline/canvas specs): act,
 * check briefly, act once more, then check with the full timeout.
 */
const with_retry = async (action: () => Promise<void>, check: (timeout: number) => Promise<void>): Promise<void> => {
	await action();
	const first = await check(RETRY_CHECK_MS).then(
		() => true,
		() => false,
	);
	if (first) return;
	await action();
	await check(STATE_TIMEOUT_MS);
};

/** Resolves once the form field matched by `selector` holds `value` (an input's value is a property, not an attribute). */
const expect_value = (page: Page, selector: string, value: string, timeout = STATE_TIMEOUT_MS): Promise<unknown> =>
	page.waitForFunction(
		([sel, expected]) => document.querySelector<HTMLInputElement | HTMLTextAreaElement>(sel)?.value === expected,
		[selector, value] as const,
		{ timeout },
	);

const tab_selected = (page: Page, prefix: string, tab: string): Promise<void> =>
	// The testid sits on the tab's label span in some navs and on the link itself in others;
	// `aria-current` is always on the link.
	visible(
		page
			.locator(
				`[data-testid="${prefix}-tab-${tab}"][aria-current="page"], [aria-current="page"]:has([data-testid="${prefix}-tab-${tab}"])`,
			)
			.first(),
	);

const tab_states = (prefix: "pipeline" | "pulse", on: StateTarget, tabs: readonly string[]): CensusState[] =>
	tabs.map((tab) => ({
		name: `tab-${tab}`,
		on,
		query: { tab },
		act: (page) => tab_selected(page, prefix, tab),
	}));

// ─── canvas ──────────────────────────────────────────────────────────

/** The HUD zoom control is a radiogroup; "neighborhood" is labelled "area". */
const CANVAS_LEVEL_LABEL = { neighborhood: "area", node: "node", detail: "detail" } as const;

const canvas_ready = (page: Page): Promise<void> =>
	visible(page.locator('[data-testid="canvas-viewport"][data-canvas-ready="true"]'), 15_000);

const camera_settled = (page: Page, timeout: number): Promise<void> =>
	visible(page.locator('[data-testid="canvas-viewport"][data-camera-settled="true"]'), timeout);

/** Same as canvas-core.spec's `clickLevel`: the HUD button, then `data-lod` on a rendered node, then a settled camera. */
const canvas_level = async (page: Page, level: keyof typeof CANVAS_LEVEL_LABEL): Promise<void> => {
	await canvas_ready(page);
	const button = page.getByRole("radio", { name: CANVAS_LEVEL_LABEL[level], exact: true });
	await with_retry(
		() => button.click(),
		(timeout) => visible(page.locator(`[data-canvas-node][data-lod="${level}"]:visible`), timeout),
	);
	await camera_settled(page, STATE_TIMEOUT_MS);
};

/** Resolves once the canvas world's CSS transform transition has finished — rects read mid-transition are stale. */
const world_transition_done = (page: Page): Promise<unknown> =>
	page.evaluate(() =>
		Promise.all(
			Array.from(document.querySelectorAll(".canvas-world")).flatMap((world) =>
				world.getAnimations().map((animation) => animation.finished),
			),
		),
	);

/**
 * The first node carrying `chip_selector` whose card sits FULLY inside the
 * canvas viewport and clear of both HUD rows, with a click point — or null.
 * The HUD rows are overlays inside the viewport, so a card can be inside the
 * viewport rect yet painted under the breadcrumb/zoom HUD (the critic's
 * clipped `canvas-*-node` shots).
 */
const framed_chip_node = (page: Page, chip_selector: string): Promise<{ id: string; x: number; y: number } | null> =>
	page.evaluate((sel) => {
		const viewport = document.querySelector('[data-testid="canvas-viewport"]')?.getBoundingClientRect();
		if (viewport === undefined) return null;
		const huds = Array.from(document.querySelectorAll("[data-canvas-hud]")).map((h) => h.getBoundingClientRect());
		const clear_of_huds = (r: DOMRect): boolean =>
			huds.every((h) => r.right <= h.left || r.left >= h.right || r.bottom <= h.top || r.top >= h.bottom);
		const node = Array.from(document.querySelectorAll("[data-canvas-node]")).find((n) => {
			const r = n.getBoundingClientRect();
			if (r.width === 0 || r.height === 0) return false;
			if (r.left < viewport.left || r.top < viewport.top || r.right > viewport.right || r.bottom > viewport.bottom)
				return false;
			if (!clear_of_huds(r)) return false;
			return n.querySelector(sel) !== null;
		});
		if (node === undefined) return null;
		const r = node.getBoundingClientRect();
		return { id: node.getAttribute("data-task-id") ?? "", x: r.x + r.width / 2, y: r.y + 24 };
	}, chip_selector);

/**
 * A canvas chip state that reaches its target: zoom to node LOD, pan until a
 * node carrying the chip sits fully framed below the HUD, click it, and only
 * resolve once that node is selected (`canvas-node-selected`).
 */
const canvas_chip_node =
	(chip_selector: string, label: string) =>
	async (page: Page): Promise<void> => {
		await canvas_level(page, "node");
		const viewport = page.getByTestId("canvas-viewport");
		await world_transition_done(page);
		let framed = await framed_chip_node(page, chip_selector);
		for (let round = 0; round < 3 && framed === null; round++) {
			// Pan the nearest chip-carrying node toward the viewport centre (48px per arrow press;
			// ArrowUp moves the content down), then re-check that it sits clear of the HUD.
			const offset = await page.evaluate((sel) => {
				const bounds = document.querySelector('[data-testid="canvas-viewport"]')?.getBoundingClientRect();
				if (bounds === undefined) return null;
				const node = Array.from(document.querySelectorAll("[data-canvas-node]")).find(
					(n) => n.getBoundingClientRect().width > 0 && n.querySelector(sel) !== null,
				);
				if (node === undefined) return null;
				const r = node.getBoundingClientRect();
				return {
					dx: r.x + r.width / 2 - (bounds.x + bounds.width / 2),
					dy: r.y + r.height / 2 - (bounds.y + bounds.height / 2),
				};
			}, chip_selector);
			if (offset === null) break;
			const vertical = Math.min(40, Math.ceil(Math.abs(offset.dy) / 48));
			const horizontal = Math.min(40, Math.ceil(Math.abs(offset.dx) / 48));
			for (let n = 0; n < vertical; n++) await viewport.press(offset.dy < 0 ? "ArrowUp" : "ArrowDown");
			for (let n = 0; n < horizontal; n++) await viewport.press(offset.dx < 0 ? "ArrowLeft" : "ArrowRight");
			await camera_settled(page, STATE_TIMEOUT_MS);
			await world_transition_done(page);
			framed = await framed_chip_node(page, chip_selector);
		}
		if (framed === null || framed.id === "")
			throw new Error(`${label}: no node carrying ${chip_selector} sits fully in the viewport below the HUD`);
		const point = framed;
		const target_id = point.id;
		await with_retry(
			() => page.mouse.click(point.x, point.y),
			(timeout) =>
				visible(page.locator(`[data-canvas-node][data-task-id="${target_id}"].canvas-node-selected`), timeout),
		);
		await camera_settled(page, STATE_TIMEOUT_MS);
	};

/** Index (among `[data-canvas-node]`) of a rendered node whose card sits fully inside the canvas viewport. */
const node_in_view = (page: Page): Promise<number> =>
	page.evaluate(() => {
		const viewport = document.querySelector('[data-testid="canvas-viewport"]')?.getBoundingClientRect();
		if (viewport === undefined) return -1;
		return Array.from(document.querySelectorAll("[data-canvas-node]")).findIndex((node) => {
			const rect = node.getBoundingClientRect();
			return (
				rect.width > 0 &&
				rect.left >= viewport.left &&
				rect.top >= viewport.top &&
				rect.right <= viewport.right &&
				rect.bottom <= viewport.bottom
			);
		});
	});

const canvas_detail_selected = async (page: Page): Promise<void> => {
	await canvas_level(page, "detail");
	const index = await node_in_view(page);
	if (index < 0) throw new Error("no canvas node fully inside the viewport at detail zoom");
	const box = await page.locator("[data-canvas-node]").nth(index).boundingBox();
	if (box === null) throw new Error("canvas node has no bounding box");
	// A pointer click at the card's header, not `locator.click()`: Playwright's scroll-into-view
	// scrolls the clipped canvas viewport itself, shifting the HUD out of frame.
	// A click selects after the double-click window; the detail panel is the proof.
	await with_retry(
		() => page.mouse.click(box.x + box.width / 2, box.y + 24),
		(timeout) => visible(page.getByTestId("canvas-node-detail-panel"), timeout),
	);
	await camera_settled(page, STATE_TIMEOUT_MS);
};

// ─── outline lenses ──────────────────────────────────────────────────

/** Select an outline row (first `client:load` click retried once), leaving keyboard focus on the container. */
const select_row = async (page: Page, task_id: string): Promise<void> => {
	const row = page.locator(`[data-task-id="${task_id}"]`).first();
	await with_retry(
		() => row.click(),
		(timeout) => visible(page.locator(`[data-task-id="${task_id}"].outline-row-selected`), timeout),
	);
};

const select_outline_row = (page: Page): Promise<void> => select_row(page, E2E_TASK_CHILD_2);

const open_lens = async (page: Page, key: "g" | "m", testid: string): Promise<void> => {
	await select_outline_row(page);
	await with_retry(
		() => page.keyboard.press(key),
		(timeout) => visible(page.getByTestId("lens-overlay"), timeout),
	);
	await visible(page.getByTestId(testid));
	// The row click can scroll the page; frame the lens from the origin.
	await page.evaluate(() => {
		window.scrollTo(0, 0);
	});
};

// ─── the list, grouped by parent ─────────────────────────────────────

const GROUPED = "?view=list&group=parent";
const OUTLINE_LIST: StateTarget = { app: "main", template: PROJECT_HOME, context: "outline", variant: GROUPED };
const CANVAS_STAGING: StateTarget = {
	app: "main",
	template: PROJECT_HOME,
	context: canvas_context_name(E2E_CANVAS_STAGING_PROJECT_ID),
};

// ─── devpad inbox (task 5.7) ─────────────────────────────────────────

const INBOX_UP: StateTarget = { app: "main", template: PROJECT_HOME, context: "inbox · mirror" };
const INBOX_UP_LIST: StateTarget = { ...INBOX_UP, variant: GROUPED };
const INBOX_CANVAS: StateTarget = { app: "main", template: PROJECT_HOME, context: "inbox · consumer" };
const INBOX_CANVAS_LIST: StateTarget = { ...INBOX_CANVAS, variant: GROUPED };
const ACCOUNT: StateTarget = { app: "main", template: "/account" };
const INBOX_SETTINGS: StateTarget = {
	app: "main",
	template: "/project/:project_id/settings",
	context: "inbox · settings",
};
const INBOX_SETTINGS_PENDING: StateTarget = {
	app: "main",
	template: "/project/:project_id/settings",
	context: "inbox · settings pending",
};
const INBOX_SETTINGS_UNLISTED: StateTarget = {
	app: "main",
	template: "/project/:project_id/settings",
	context: "inbox · settings unlisted",
};

export const CENSUS_STATES: readonly CensusState[] = [
	// `runs` is the base pipeline shot; `overview` the base pulse shot.
	...tab_states(
		"pipeline",
		{ app: "main", template: "/project/:project_id/pipeline", context: "pipeline · awaiting approval" },
		["grants", "templates", "dashboard"],
	),
	// Pulse twice: the outline project is the populated pulse fixture (`tests/render/pulse-fixture.ts`),
	// the pipeline project gets empty 204s — every tab is shot both ways.
	...tab_states("pulse", { app: "main", template: "/project/:project_id/pulse", context: "outline" }, [
		"errors",
		"logs",
		"requests",
		"subscriptions",
	]),
	...tab_states(
		"pulse",
		{ app: "main", template: "/project/:project_id/pulse", context: "pipeline · awaiting approval" },
		["errors", "logs", "requests", "subscriptions"],
	),
	{
		name: "rollback-modal",
		viewport: true,
		// The external run's modal carries the migrations warning the audit flagged.
		on: { app: "main", template: RUN_ROUTE, context: "external · unconfirmed" },
		act: async (page) => {
			const trigger = page.getByTestId("run-overflow-trigger");
			await with_retry(
				async () => {
					await trigger.click();
					await page.getByTestId("run-rollback").click();
				},
				(timeout) => visible(page.getByTestId("rollback-migrations-note"), timeout),
			);
			await visible(page.getByRole("dialog").getByRole("button", { name: "roll back" }));
		},
	},
	{
		name: "docs-viewer",
		on: { app: "main", template: "/project/:project_id/docs", context: "outline" },
		act: async (page) => {
			const item = page.getByTestId("doc-list-item").filter({ hasText: "Render crawl plan" });
			await with_retry(
				() => item.first().click(),
				(timeout) => visible(page.getByTestId("doc-viewer"), timeout),
			);
			await visible(page.frameLocator('[data-testid="doc-render-frame"]').locator("text=A seeded plan document."));
		},
	},
	{
		name: "canvas-neighborhood",
		on: CANVAS_STAGING,
		desktop_only: true,
		act: (page) => canvas_level(page, "neighborhood"),
	},
	{ name: "canvas-node", on: CANVAS_STAGING, desktop_only: true, act: (page) => canvas_level(page, "node") },
	{ name: "canvas-detail-selected", on: CANVAS_STAGING, desktop_only: true, act: canvas_detail_selected },
	{ name: "graph-lens", on: OUTLINE_LIST, viewport: true, act: (page) => open_lens(page, "g", "lens-graph-node") },
	{
		name: "milestone-lens",
		on: OUTLINE_LIST,
		viewport: true,
		act: (page) => open_lens(page, "m", "lens-milestone-card"),
	},
	{
		name: "profile-dropdown",
		viewport: true,
		on: { app: "media", template: "/timeline", context: "media · synced profile" },
		act: async (page) => {
			const trigger = page.locator(".profile-selector-button");
			await with_retry(
				() => trigger.first().click(),
				(timeout) => visible(page.locator(".dropdown-menu"), timeout),
			);
		},
	},
	{
		// A hydrated island's <textarea>/<select> ignore an SSR `value` attribute: the editor
		// must still show child-1's stored description and selects after hydration.
		// Pinned to the `todo` context: the locked-mirror editors have no `textarea#description`
		// (inbox skill, UI lessons phase 5).
		name: "editor-fields",
		on: { app: "main", template: "/todo/:todo_id", context: "todo" },
		act: async (page) => {
			await visible(page.getByTestId("task-editor"));
			const fields: readonly (readonly [string, string])[] = [
				["textarea#description", E2E_TASK_CHILD_1_DESCRIPTION],
				["select#progress", "IN_PROGRESS"],
				["select#priority", "HIGH"],
				["select#visibility", "PRIVATE"],
				["select#project-selector", E2E_OUTLINE_PROJECT_ID],
			];
			const wrong: string[] = [];
			for (const [selector, value] of fields) {
				const held = await expect_value(page, selector, value, RETRY_CHECK_MS).then(
					() => true,
					() => false,
				);
				if (!held)
					wrong.push(
						`${selector} holds ${JSON.stringify(await page.locator(selector).inputValue())}, expected ${JSON.stringify(value)}`,
					);
			}
			if (wrong.length > 0) throw new Error(wrong.join("; "));
		},
	},
	{
		// The GitHub card's repo visibility panel opened: shown/hidden rows, toggles, type checkboxes.
		name: "visibility-panel",
		on: { app: "media", template: "/connections", context: "media · synced profile" },
		act: async (page) => {
			const trigger = page.getByTestId("media-visibility-panel").locator("button[aria-expanded]").first();
			await with_retry(
				async () => {
					if ((await trigger.getAttribute("aria-expanded")) !== "true") await trigger.click();
				},
				(timeout) => visible(page.getByTestId("media-visibility-row"), timeout),
			);
		},
	},
	{
		name: "waiting-on-you",
		viewport: true,
		on: { app: "main", template: "/todo" },
		act: async (page) => {
			await visible(page.getByTestId("waiting-card"));
			// The github-inbox fixture's kind:"human" task rides the same aggregate (D5-A).
			await visible(page.locator('[data-testid="waiting-card"][data-kind="human_task"]'));
			await page.getByTestId("waiting-on-you").scrollIntoViewIfNeeded();
		},
	},
	{
		// Importing a repo fills the fields and locks the GitHub url; saving
		// without an id shows the error Banner (no write reaches the API).
		name: "github-import",
		on: { app: "main", template: "/project/create" },
		act: async (page) => {
			const importer = page.locator("#project-importer");
			await with_retry(
				async () => {
					await importer.fill(IMPORT_REPO.name);
					await importer.dispatchEvent("change");
				},
				async (timeout) => {
					await expect_value(page, "#name", IMPORT_REPO.name, timeout);
				},
			);
			await expect_value(page, "#description", IMPORT_REPO.description);
			await expect_value(page, "#github_url", IMPORT_REPO.html_url);
			if (!(await page.locator("#github_url").isDisabled()))
				throw new Error("#github_url is editable while a repo is imported");
			await page.locator("#project_id").fill("");
			await page.locator("#submit").click();
			await visible(page.getByTestId("project-settings-error"));
		},
	},
	{
		// The same user, signed in through a session without a GitHub token:
		// the import field gives way to the "connect GitHub" banner.
		name: "no-github",
		on: { app: "main", template: "/project/create" },
		act: async (page) => {
			await page
				.context()
				.addCookies([{ name: SESSION_COOKIE_NAME, value: NO_GITHUB_SESSION_COOKIE_VALUE, url: page.url() }]);
			await page.reload();
			await visible(page.getByTestId("github-connect"));
		},
	},
	// ─── devpad inbox (task 5.7) ─────────────────────────────────────
	{
		// D1-B at node LOD: the short `#n` issue chip and the github cline on the
		// mirrored node — framed below the HUD and selected, never clipped.
		name: "canvas-issue-node",
		on: INBOX_UP,
		desktop_only: true,
		act: canvas_chip_node('[data-testid="issue-chip"]', "canvas-issue-node"),
	},
	{
		// D4-B at node LOD: the consumer node's "waiting on <ref> · state · Nd" cline,
		// framed below the HUD and selected.
		name: "canvas-upstream-node",
		on: INBOX_CANVAS,
		desktop_only: true,
		act: canvas_chip_node('[data-testid="upstream-chip"]', "canvas-upstream-node"),
	},
	{
		// D3: space on an IN_PROGRESS locked mirror raises the hint toast and never sends /done.
		name: "mirror-done-hint",
		on: INBOX_UP_LIST,
		viewport: true,
		act: async (page) => {
			await select_row(page, E2E_TASK_MIRROR_OPEN);
			await page.keyboard.press(" ");
			await visible(page.getByTestId("mirror-done-hint"));
			// The toast fades in over 200ms — shoot it settled (computed opacity 1),
			// never mid-fade.
			await page.waitForFunction(
				() => {
					const el = document.querySelector('[data-testid="mirror-done-hint"]');
					return el !== null && Number(getComputedStyle(el).opacity) >= 0.99;
				},
				{ timeout: STATE_TIMEOUT_MS },
			);
		},
	},
	{
		// D7 connected: the section header's "add account" (install_url needs the App configured).
		name: "github-add-account",
		on: ACCOUNT,
		act: async (page) => {
			await visible(page.getByTestId("github-section"));
			await visible(page.getByTestId("github-add-account"));
			await visible(page.locator('[data-testid="github-installation"][data-login="f0rbit"]'));
			await visible(page.locator('[data-testid="github-installation"][data-login="f0rbit-labs"]'));
		},
	},
	{
		// D8: the user installation's unmapped groundwork/hackertui rows. The list
		// auto-expands whenever a repo is unlinked (first-connect UX), so the
		// toggle is only clicked when it starts collapsed.
		name: "github-repos-expanded",
		on: ACCOUNT,
		act: async (page) => {
			const toggle = page
				.locator('[data-testid="github-installation"][data-login="f0rbit"]')
				.getByTestId("github-repos-toggle");
			const already_open = await page.getByTestId("github-repos-expanded").isVisible();
			if (!already_open)
				await with_retry(
					() => toggle.click(),
					(timeout) => visible(page.getByTestId("github-repos-expanded"), timeout),
				);
			await visible(page.locator('[data-testid="github-repo-row"][data-repo="f0rbit/groundwork"]'));
			await visible(page.locator('[data-testid="github-repo-row"][data-repo="f0rbit/hackertui"]'));
		},
	},
	{
		// D7: the disconnect confirm, opened on the suspended org row. Cancel only —
		// the census never disconnects (and each shot gets a fresh context anyway).
		name: "github-disconnect-modal",
		on: ACCOUNT,
		viewport: true,
		act: async (page) => {
			const disconnect = page
				.locator('[data-testid="github-installation"][data-login="f0rbit-labs"]')
				.getByRole("button", { name: "disconnect" });
			await with_retry(
				() => disconnect.click(),
				(timeout) => visible(page.getByTestId("github-disconnect-modal"), timeout),
			);
			await visible(page.getByRole("dialog").getByRole("button", { name: "cancel" }));
		},
	},
	{
		// The callback Banner, query-driven (the page strips the query via replaceState on mount,
		// but the Banner stays rendered — its visibility is the state).
		name: "github-connected-banner",
		on: ACCOUNT,
		query: { github: "connected" },
		act: (page) => visible(page.locator('[data-testid="github-callback-banner"][data-code="connected"]')),
	},
	{
		name: "github-error-not-org-admin",
		on: ACCOUNT,
		query: { github_error: "not_org_admin" },
		act: (page) => visible(page.locator('[data-testid="github-callback-banner"][data-code="not_org_admin"]')),
	},
	{
		name: "github-error-already-claimed",
		on: ACCOUNT,
		query: { github_error: "installation_already_claimed" },
		act: (page) =>
			visible(page.locator('[data-testid="github-callback-banner"][data-code="installation_already_claimed"]')),
	},
	{
		name: "github-error-identity-mismatch",
		on: ACCOUNT,
		query: { github_error: "github_identity_mismatch" },
		act: (page) =>
			visible(page.locator('[data-testid="github-callback-banner"][data-code="github_identity_mismatch"]')),
	},
	{
		// The zero-installation user's session (cookie swap, same pattern as `no-github`):
		// App configured, no installations → the explainer plus the connect primary.
		name: "github-not-connected",
		on: ACCOUNT,
		act: async (page) => {
			await page
				.context()
				.addCookies([{ name: SESSION_COOKIE_NAME, value: NO_INSTALLATIONS_SESSION_COOKIE_VALUE, url: page.url() }]);
			await page.reload();
			await visible(page.getByTestId("github-not-connected"));
			await visible(page.getByTestId("github-connect-button"));
		},
	},
	{
		// D8 settings: the picker with its live sync-state line ("synced 4m ago · 12 open issues
		// mirrored" + sync now). A native <select> popup can't be screenshotted, so the state
		// is named for what it shows: the picker fully rendered with its sync status.
		name: "repo-picker-status",
		on: INBOX_SETTINGS,
		act: async (page) => {
			await visible(page.getByTestId("repo-picker"));
			await visible(page.getByTestId("repo-sync-status"));
			await visible(page.getByTestId("repo-sync-now"));
		},
	},
	{
		// The picker of a linked repo that has never been reconciled: "first sync
		// pending: open issues backfill within 5 minutes".
		name: "repo-sync-pending",
		on: INBOX_SETTINGS_PENDING,
		act: async (page) => {
			await visible(page.getByTestId("repo-picker"));
			await visible(page.getByTestId("repo-sync-status").filter({ hasText: "first sync pending" }));
		},
	},
	{
		// The picker of a repo that is in NO github app installation: the warning
		// banner ("isn't in your github app installation, so issues won't mirror").
		name: "repo-not-in-app",
		on: INBOX_SETTINGS_UNLISTED,
		act: async (page) => {
			await visible(page.getByTestId("repo-picker"));
			await visible(page.getByTestId("repo-sync-status").filter({ hasText: "isn't in your github app" }));
		},
	},
	{
		// The not-configured environment: the same /account page on a second boot
		// WITHOUT the GitHub App config — the explainer note, no connect flow.
		name: "github-not-configured",
		on: ACCOUNT,
		act: async (page) => {
			await page
				.context()
				.addCookies([
					{ name: SESSION_COOKIE_NAME, value: NO_APP_SESSION_COOKIE_VALUE, url: UNCONFIGURED_ORIGIN.value },
				]);
			await page.goto(`${UNCONFIGURED_ORIGIN.value}/account`);
			await visible(page.getByTestId("github-not-configured"));
			await visible(page.getByTestId("github-section"));
		},
	},
	{
		// The upstream chip's "awaiting release" variant: a closed released-mode
		// blocker's info chip on the consumer project's outline list.
		name: "upstream-awaiting-release",
		on: INBOX_CANVAS_LIST,
		act: async (page) => {
			await visible(page.locator('[data-testid="upstream-chip"]').filter({ hasText: "awaiting release" }));
		},
	},
];

export const state_matches = (
	on: StateTarget,
	target: { app: AppName; template: string; context: string; variant: string },
): boolean =>
	on.app === target.app &&
	on.template === target.template &&
	(on.context === undefined || on.context === target.context) &&
	(on.variant ?? "") === target.variant;
