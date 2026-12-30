import { execFileSync } from "node:child_process";
import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import { E2E_INBOX_MIRROR_PROJECT_ID, E2E_TASK_HUMAN, E2E_TASK_HUMAN_TITLE } from "./fixtures/github-issues-ids";
import { E2E_OUTLINE_PROJECT_ID, E2E_SESSION_ID, E2E_TASK_STAGE_REVIEW } from "./fixtures/outline-ids";

/** The project home's list tab: the shared /todo list scoped to one project. */
const inject_test_user = async (context: BrowserContext) => {
	await context.route(
		() => true,
		async (route) => {
			await route.continue({ headers: { ...route.request().headers(), "X-Test-User": "true" } });
		},
	);
	await context.addCookies([{ name: "auth_session", value: E2E_SESSION_ID, domain: "localhost", path: "/" }]);
};

const open_list = async (page: Page, project_id: string) => {
	await page.goto(`/project/${project_id}?view=list`);
	await page.waitForLoadState("networkidle");
	await expect(page.getByTestId("task-filters")).toBeVisible();
};

test.describe("project list", () => {
	test.describe.configure({ mode: "serial" });

	// Other specs complete these fixture rows; start from the seeded state.
	test.beforeAll(() => {
		execFileSync("bun", ["run", "tests/e2e/seed.ts"], {
			env: { ...process.env, TEST_ENV: "local" },
			stdio: "ignore",
		});
	});

	test("shows this project's tasks even when the session points at another project", async ({ page, context }) => {
		await inject_test_user(context);
		await context.addInitScript((id) => {
			sessionStorage.setItem("devpad_project_context", JSON.stringify({ id, name: id }));
		}, E2E_INBOX_MIRROR_PROJECT_ID);
		await open_list(page, E2E_OUTLINE_PROJECT_ID);

		const list = page.locator(".task-list");
		await expect(list).toContainText("Standalone leaf task");
		await expect(list).not.toContainText(E2E_TASK_HUMAN_TITLE);
		await expect(page.locator('[id^="task-filter-project"]')).toHaveCount(0);
	});

	test("completed tasks are hidden until the sort asks for them", async ({ page, context }) => {
		await inject_test_user(context);
		await open_list(page, E2E_OUTLINE_PROJECT_ID);

		const done = page.locator(".task-list").getByText("Polish the ripple lens");
		await expect(done).toHaveCount(0);
		await expect(page.getByTestId("task-list-tail")).toContainText("completed hidden");

		await page.locator("#task-sort").selectOption("recent");
		await expect(done).toBeVisible();
	});

	test("quick add puts the task on the list", async ({ page, context }) => {
		await inject_test_user(context);
		await open_list(page, E2E_OUTLINE_PROJECT_ID);

		const title = `quick add ${String(Date.now())}`;
		const input = page.getByLabel("new task title");
		await input.fill(title);
		await input.press("Enter");
		await expect(page.locator(".task-list")).toContainText(title);
		await expect(input).toHaveValue("");
	});

	test("a ?node= deep link shows the sign-off action", async ({ page, context }) => {
		await inject_test_user(context);

		await page.goto(`/project/${E2E_OUTLINE_PROJECT_ID}/work?node=${E2E_TASK_STAGE_REVIEW}`);
		await expect(page.getByTestId("checkpoints")).toBeVisible();

		await page.goto(`/project/${E2E_INBOX_MIRROR_PROJECT_ID}?view=list&node=${E2E_TASK_HUMAN}`);
		await expect(page.getByTestId("outline-zoom-title")).toHaveText(E2E_TASK_HUMAN_TITLE);
		await expect(page.getByTestId("task-signoff")).toHaveText("mark done");
	});

	test("a stale node falls back to the flat list", async ({ page, context }) => {
		await inject_test_user(context);
		const response = await page.goto(`/project/${E2E_OUTLINE_PROJECT_ID}?view=list&node=task_missing`);
		expect(response?.status()).toBe(200);
		await expect(page.getByTestId("task-filters")).toBeVisible();
		await expect(page.getByTestId("outline")).toHaveCount(0);
	});

	test("a phone gets the list without tabs and keeps the saved view", async ({ browser }) => {
		const context = await browser.newContext({
			viewport: { width: 360, height: 800 },
			userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148",
		});
		await inject_test_user(context);
		const page = await context.newPage();
		await open_list(page, E2E_OUTLINE_PROJECT_ID);

		await expect(page.getByRole("tab")).toHaveCount(0);
		await expect(page.locator(".canvas-viewport")).toHaveCount(0);
		const cookies = await context.cookies();
		expect(cookies.map((cookie) => cookie.name)).not.toContain("canvas_view");
		await context.close();
	});
});
