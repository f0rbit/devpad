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
import {
	type AppName,
	canvas_context_name,
	IMPORT_REPO,
	NO_GITHUB_SESSION_COOKIE_VALUE,
	PROJECT_HOME,
	RUN_ROUTE,
	SESSION_COOKIE_NAME,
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
 * attaches its delegated listeners (AGENTS.md, outline/canvas specs): act,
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

const select_outline_row = async (page: Page): Promise<void> => {
	const row = page.locator(`[data-task-id="${E2E_TASK_CHILD_2}"]`).first();
	await with_retry(
		() => row.click(),
		(timeout) => visible(page.locator(`[data-task-id="${E2E_TASK_CHILD_2}"].outline-row-selected`), timeout),
	);
};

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

// ─── the list ────────────────────────────────────────────────────────

const OUTLINE_LIST: StateTarget = { app: "main", template: PROJECT_HOME, context: "outline", variant: "?view=list" };
const CANVAS_STAGING: StateTarget = {
	app: "main",
	template: PROJECT_HOME,
	context: canvas_context_name(E2E_CANVAS_STAGING_PROJECT_ID),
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
		name: "editor-fields",
		on: { app: "main", template: "/todo/:todo_id" },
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
];

export const state_matches = (
	on: StateTarget,
	target: { app: AppName; template: string; context: string; variant: string },
): boolean =>
	on.app === target.app &&
	on.template === target.template &&
	(on.context === undefined || on.context === target.context) &&
	(on.variant ?? "") === target.variant;
