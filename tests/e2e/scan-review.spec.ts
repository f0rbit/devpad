import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import {
	E2E_SCAN_PROJECT_ID,
	E2E_SCAN_PROJECT_SLUG,
	E2E_SCAN_TASK_TITLE,
	E2E_SESSION_ID,
} from "./fixtures/scan-review-ids";

const inject_test_user = async (context: BrowserContext) => {
	await context.route(
		() => true,
		async (route) => {
			await route.continue({ headers: { ...route.request().headers(), "X-Test-User": "true" } });
		},
	);
	await context.addCookies([{ name: "auth_session", value: E2E_SESSION_ID, domain: "localhost", path: "/" }]);
};

const scan_card = (page: Page) => page.locator('[data-testid="waiting-card"][data-kind="scan_diff"]');

test.describe("scan review", () => {
	// Serial: the last test consumes the one seeded PENDING diff.
	test.describe.configure({ mode: "serial" });

	test("a link carrying the project row id lands on the slug URL", async ({ page, context }) => {
		await inject_test_user(context);
		await page.goto(`/project/${E2E_SCAN_PROJECT_ID}/tasks/update?from=old-link`);
		await expect(page).toHaveURL(new RegExp(`/project/${E2E_SCAN_PROJECT_SLUG}/tasks/update\\?from=old-link$`));
	});

	test("opens from the waiting card, hydrates, and ignoring clears the card", async ({ page, context }) => {
		await inject_test_user(context);
		await page.goto("/todo");
		await scan_card(page).getByRole("link", { name: "open" }).click();
		await expect(page).toHaveURL(new RegExp(`/project/${E2E_SCAN_PROJECT_SLUG}/tasks/update$`));

		await page.waitForLoadState("networkidle");
		await expect(page.getByTestId("scan-ignore")).toBeVisible();
		// Scoped: the dev toolbar prints the island props, title included.
		await expect(page.locator(".diff-list").getByText(E2E_SCAN_TASK_TITLE)).toHaveCount(1);
		await expect(page.getByTestId("island-error")).toHaveCount(0);

		const ignore = page.getByTestId("scan-ignore");
		await expect(async () => {
			if (await ignore.isVisible()) await ignore.click();
			await expect(page.getByText("No updates waiting.")).toBeVisible({ timeout: 3000 });
		}).toPass();

		await page.goto("/todo");
		await expect(scan_card(page)).toHaveCount(0);
	});
});
