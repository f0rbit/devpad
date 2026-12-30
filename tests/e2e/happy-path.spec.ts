import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import { E2E_SESSION_ID } from "./fixtures/outline-ids";

/**
 * The core devpad loop against today's UI: create a project (the save error
 * Banner first), add tasks, add a milestone and a goal (creating either lands
 * on the outline at `?view=list`, where `/goals` redirects; milestones and
 * goals show in its milestone lens, `m`), then read it back in the history.
 */

const inject_test_user = async (context: BrowserContext) => {
	await context.route(
		() => true,
		async (route) => {
			await route.continue({ headers: { ...route.request().headers(), "X-Test-User": "true" } });
		},
	);
	// The worker validates the session cookie on browser API calls (project create).
	await context.addCookies([{ name: "auth_session", value: E2E_SESSION_ID, domain: "localhost", path: "/" }]);
};

/** The first click on a `client:load` island can land before hydration (testing-harness skill): click, check, click once more. */
const click_until = async (target: ReturnType<Page["locator"]>, check: () => Promise<void>) => {
	await target.click();
	const settled = await check().then(
		() => true,
		() => false,
	);
	if (settled) return;
	await target.click();
	await check();
};

/** Opens the outline's milestone lens (`m`) — the outline container must hold focus first. */
const open_milestone_lens = async (page: Page) => {
	const lens = page.getByTestId("lens-overlay");
	await page.getByTestId("outline").focus();
	await page.keyboard.press("m");
	const open = await lens.waitFor({ state: "visible", timeout: 3_000 }).then(
		() => true,
		() => false,
	);
	if (open) return;
	await page.getByTestId("outline").focus();
	await page.keyboard.press("m");
	await expect(lens).toBeVisible({ timeout: 5_000 });
};

/** Forms are `client:load` islands or inline scripts: fill only once the page has settled, or hydration resets the fields. */
const open_form = async (page: Page, url: string) => {
	await page.goto(url);
	await page.waitForLoadState("networkidle");
};

const create_task = async (page: Page, title: string, project_name: string) => {
	await open_form(page, "/todo/new");
	await page.fill("#title", title);
	await page.fill("#summary", `${title} summary`);
	await page.fill("#description", `${title} description`);
	await page.selectOption("#project-selector", { label: project_name });
	await page.selectOption("#progress", "UNSTARTED");
	await click_until(page.locator("#save-button"), () => page.waitForURL(/\/todo\/(?!new$)[^/]+$/, { timeout: 5_000 }));
	await page.waitForLoadState("networkidle");
};

test.describe("happy path", () => {
	test("project → tasks → milestone and goal → history", async ({ page, context }) => {
		await inject_test_user(context);

		const project_id = `test-project-${String(Date.now())}`;
		const project_name = `Test Project ${project_id.slice(-6)}`;
		const list_url = new RegExp(`/project/${project_id}\\?view=list$`);

		// 1. Create the project; saving without an id shows the error Banner.
		await open_form(page, "/project/create");
		await click_until(page.locator("#submit"), () =>
			expect(page.getByTestId("project-settings-error")).toBeVisible({ timeout: 3_000 }),
		);
		await expect(page.getByTestId("project-settings-error")).toContainText("a project needs an id");

		await page.fill("#project_id", project_id);
		await page.fill("#name", project_name);
		await page.fill("#description", "A test project for E2E testing");
		await page.selectOption("#status", "development");
		await page.selectOption("#visibility", "private");
		await page.click("#submit");
		await page.waitForURL(`/project/${project_id}`);
		await page.waitForLoadState("networkidle");

		// 2. Two tasks in the project.
		await create_task(page, "Test Task 1", project_name);
		await create_task(page, "Test Task 2", project_name);

		// 3. A milestone; creating it lands on the outline, which lists the tasks.
		await open_form(page, `/project/${project_id}/milestone/new`);
		await page.fill("#name", "Test Milestone");
		await page.fill("#description", "A test milestone for the project");
		await page.fill("#target-version", "v1.0.0");
		await click_until(page.locator("#submit-milestone"), () => page.waitForURL(list_url, { timeout: 5_000 }));
		await page.waitForLoadState("networkidle");

		const rows = page.getByTestId("outline").locator(".outline-row[data-task-id]");
		await expect(rows.filter({ hasText: "Test Task 1" })).toBeVisible({ timeout: 10_000 });
		await expect(rows.filter({ hasText: "Test Task 2" })).toBeVisible();

		await open_milestone_lens(page);
		const milestone_card = page.getByTestId("lens-milestone-card").filter({ hasText: "Test Milestone" });
		await expect(milestone_card).toBeVisible();
		const milestone_id = await milestone_card.getAttribute("data-task-id");
		expect(milestone_id).toBeTruthy();

		// 4. A goal under the milestone, listed in its lens card.
		await open_form(page, `/project/${project_id}/milestone/${milestone_id ?? ""}/goal/new`);
		await page.fill("#name", "Test Goal 1");
		await page.fill("#description", "First goal for the milestone");
		await click_until(page.locator("#submit-goal"), () => page.waitForURL(list_url, { timeout: 5_000 }));
		await page.waitForLoadState("networkidle");

		await open_milestone_lens(page);
		const card = page.locator(`[data-testid="lens-milestone-card"][data-task-id="${milestone_id ?? ""}"]`);
		await card.locator(".lens-milestone-expand").click();
		await expect(card.locator(".lens-milestone-child", { hasText: "Test Goal 1" })).toBeVisible();

		// 5. The project's history records the work.
		await page.goto(`/project/${project_id}/history`);
		const history = page.getByTestId("history-timeline");
		await expect(history).toBeVisible();
		await expect(history).toContainText("Test Task 1");
		await expect(history).toContainText("Test Task 2");
	});
});
