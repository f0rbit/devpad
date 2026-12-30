import { execFileSync } from "node:child_process";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import {
	E2E_INBOX_CONSUMER_PROJECT_ID,
	E2E_INBOX_MIRROR_PROJECT_ID,
	E2E_SESSION_ID,
	E2E_TASK_HUMAN_BLOCKS_TITLE,
	E2E_TASK_HUMAN_INSTRUCTIONS,
	E2E_TASK_HUMAN_TITLE,
	E2E_TASK_MIRROR_DETACHED,
	E2E_TASK_MIRROR_DETACHED_NUMBER,
	E2E_TASK_MIRROR_OPEN,
	E2E_TASK_MIRROR_OPEN_FOOTER,
	E2E_TASK_MIRROR_OPEN_TITLE,
} from "./fixtures/github-issues-ids";

/**
 * devpad-inbox UI (plan phase 5, task 5.7) — the mirrored-task surfaces e2e:
 * the locked editor (D2/D3), the outline advance hint (D3), the upstream chips
 * (D4), the needs-you card (D5) and /account's installation rows + disconnect
 * confirm (D7). Visual fidelity lives in the census states; this file proves
 * behaviour through the real client.
 *
 * `X-Test-User` fakes Astro's SSR auth; every mutation goes through
 * `getBrowserClient()` (cookie-authed fetches to the worker), so the context
 * also needs the real `auth_session` cookie. Serial mode: the last test
 * completes the seeded human task — a deliberate fixture mutation no other
 * test may run before it. `beforeAll` re-runs the idempotent seed (delete-then-
 * insert on fixed ids) so `--repeat-each` starts every pass from the fixture.
 */
const inject_test_user = async (context: BrowserContext) => {
	await context.route(
		() => true,
		async (route) => {
			await route.continue({ headers: { ...route.request().headers(), "X-Test-User": "true" } });
		},
	);
	await context.addCookies([{ name: "auth_session", value: E2E_SESSION_ID, domain: "localhost", path: "/" }]);
};

/** The first interaction on a `client:load` island can land before hydration — retry once (testing-harness skill, outline specs). */
const clickWithRetry = async (page: Page, action: () => Promise<void>, check: () => Promise<void>) => {
	await action();
	try {
		await check();
	} catch {
		await action();
		await check();
	}
};

const gotoEditor = async (page: Page, task_id: string) => {
	await page.goto(`/todo/${task_id}`);
	await page.waitForLoadState("networkidle");
	await expect(page.getByTestId("task-editor")).toBeVisible();
};

const gotoOutlineList = async (page: Page, project_id: string) => {
	await page.goto(`/project/${project_id}?view=list&group=parent`);
	await page.waitForLoadState("networkidle");
	await expect(page.getByTestId("outline")).toBeVisible();
};

const save = async (page: Page) => {
	await clickWithRetry(
		page,
		() => page.locator("#save-button").click(),
		() => page.locator('[data-request-state="saved"]').waitFor({ timeout: 5000 }),
	);
	await expect(page.locator('[data-request-state="error"]')).toHaveCount(0);
};

test.describe("inbox ui (github mirrors)", () => {
	test.describe.configure({ mode: "serial" });

	test.beforeAll(() => {
		execFileSync("bun", ["run", "tests/e2e/seed.ts"], {
			env: { ...process.env, TEST_ENV: "local" },
			stdio: "ignore",
		});
	});

	test("locked mirror editor: title/description are github's, the rest still saves", async ({ page, context }) => {
		await inject_test_user(context);
		await gotoEditor(page, E2E_TASK_MIRROR_OPEN);

		// D2-A: locked title renders as a heading, never a disabled input.
		const locked_title = page.getByTestId("task-locked-title");
		await expect(locked_title).toHaveText(E2E_TASK_MIRROR_OPEN_TITLE);
		await expect(page.locator("input.editor-shell-title")).toHaveCount(0);

		// The "edit on github" link carries the seeded issue url.
		await expect(page.getByTestId("task-locked-edit-link")).toHaveAttribute(
			"href",
			"https://github.com/f0rbit/ui/issues/23",
		);

		// The locked description is text (bot footer included), not a textarea.
		await expect(page.getByTestId("task-locked-description")).toContainText(E2E_TASK_MIRROR_OPEN_FOOTER);
		await expect(page.locator("textarea#description")).toHaveCount(0);

		// D6-A: the github provenance glyph sits inline in the status line.
		await expect(page.locator(".editor-shell-status .ai-provenance--github")).toHaveCount(1);

		// Editable fields still save: priority round-trips, the locked title does not move.
		await page.locator("select#priority").selectOption("HIGH");
		await save(page);
		await page.reload();
		await page.waitForLoadState("networkidle");
		await expect(page.getByTestId("task-locked-title")).toHaveText(E2E_TASK_MIRROR_OPEN_TITLE);
		await expect(page.locator("select#priority")).toHaveValue("HIGH");
	});

	test("locked status segment: done is disabled and says where completion comes from", async ({ page, context }) => {
		await inject_test_user(context);
		await gotoEditor(page, E2E_TASK_MIRROR_OPEN);

		const status = page.getByTestId("task-status-locked");
		await expect(status).toBeVisible();
		await expect(status.getByRole("radio", { name: /doing/ })).toHaveAttribute("aria-checked", "true");
		await expect(status.getByRole("radio", { name: /done/ })).toBeDisabled();

		// D3-A open-issue caption + the "open issue ↗" link.
		await expect(page.getByTestId("task-status-caption")).toContainText("done comes from github: close #23");
		await expect(page.getByTestId("task-status-caption").getByRole("link")).toHaveAttribute(
			"href",
			"https://github.com/f0rbit/ui/issues/23",
		);
	});

	test("space on a locked IN_PROGRESS mirror shows the hint and never completes", async ({ page, context }) => {
		await inject_test_user(context);
		await gotoOutlineList(page, E2E_INBOX_MIRROR_PROJECT_ID);

		const row = page.locator(`[data-task-id="${E2E_TASK_MIRROR_OPEN}"]`).first();
		await clickWithRetry(
			page,
			() => row.click(),
			() => expect(row).toHaveClass(/outline-row-selected/),
		);
		await page.keyboard.press(" ");
		await expect(page.getByTestId("mirror-done-hint")).toBeVisible();

		// No /done was sent: the task is still IN_PROGRESS after a reload.
		await gotoEditor(page, E2E_TASK_MIRROR_OPEN);
		await expect(page.getByTestId("task-status-locked").getByRole("radio", { name: /doing/ })).toHaveAttribute(
			"aria-checked",
			"true",
		);
	});

	test("upstream chips: 20-day blocker warns, a fresh one stays info", async ({ page, context }) => {
		await inject_test_user(context);
		await gotoOutlineList(page, E2E_INBOX_CONSUMER_PROJECT_ID);

		// The 20-day-old blocks link is past the 14-day threshold → warning tone,
		// ref ui#17, "· 20d" suffix; the tooltip always carries the full ref (AD-4).
		const warning = page.locator('[data-testid="upstream-chip"][data-tone="warning"]');
		await expect(warning).toHaveCount(1);
		await expect(warning).toContainText("ui#17");
		await expect(warning).toContainText("20d");
		await expect(warning).toHaveAttribute("title", /f0rbit\/ui#17/);

		// The fresh blocker (ui#15, link created at seed time) keeps the info tone,
		// as does the closed released-mode blocker (ui#26 · awaiting release).
		const info = page.locator('[data-testid="upstream-chip"][data-tone="info"]');
		await expect(info).toHaveCount(2);
		await expect(info.filter({ hasText: "ui#15" })).toHaveCount(1);
		await expect(info.filter({ hasText: "ui#26" })).toContainText("awaiting release");
	});

	test("detached mirror: the editor is unlocked again and saves", async ({ page, context }) => {
		await inject_test_user(context);
		const original = "Detached mirror keeps its issue link";
		await gotoEditor(page, E2E_TASK_MIRROR_DETACHED);

		// D2-A detached: a one-line muted note in the editor header, normal inputs
		// back, the issue ref a real link, the issue link kept.
		await expect(page.getByTestId("task-detached-note")).toContainText(`ui#${String(E2E_TASK_MIRROR_DETACHED_NUMBER)}`);
		await expect(page.getByTestId("task-detached-note")).toContainText("no longer synced");
		await expect(page.getByTestId("task-detached-issue-link")).toHaveAttribute(
			"href",
			`https://github.com/f0rbit/ui/issues/${String(E2E_TASK_MIRROR_DETACHED_NUMBER)}`,
		);
		const title = page.locator("input#title");
		await expect(title).toBeEditable();
		await expect(page.locator('[data-testid="task-status-locked"]')).toHaveCount(0);

		await title.fill(`${original} (edited)`);
		await save(page);
		await page.reload();
		await page.waitForLoadState("networkidle");
		await expect(page.locator("input#title")).toHaveValue(`${original} (edited)`);

		// Restore the fixture title so the census page shot stays stable within a run.
		try {
			await page.locator("input#title").fill(original);
			await save(page);
		} finally {
			await page.goto(`/todo/${E2E_TASK_MIRROR_DETACHED}`);
			await page.waitForLoadState("networkidle");
			await expect(page.locator("input#title")).toHaveValue(original);
		}
	});

	test("/account: installation rows, suspended org, disconnect confirm cancels", async ({ page, context }) => {
		await inject_test_user(context);
		await page.goto("/account");
		await page.waitForLoadState("networkidle");

		// With installations seeded the rows render and the header offers "add account"
		// (the first-connect button and the not-configured note are empty-state only).
		await expect(page.getByTestId("github-section")).toBeVisible();
		await expect(page.getByTestId("github-not-configured")).toHaveCount(0);
		await expect(page.getByTestId("github-add-account")).toBeVisible();
		await expect(page.getByTestId("github-connect-button")).toHaveCount(0);

		// D7 rows: the user installation, and the suspended org with its paused-sync meta.
		const user_row = page.locator('[data-testid="github-installation"][data-login="f0rbit"]');
		await expect(user_row).toBeVisible();
		await expect(user_row).toContainText("user");
		const org_row = page.locator('[data-testid="github-installation"][data-login="f0rbit-labs"]');
		await expect(org_row).toBeVisible();
		await expect(org_row).toContainText("org");
		await expect(org_row).toContainText("suspended");
		await expect(org_row).toContainText("sync paused until unsuspended on github");

		// First-connect UX: the user installation has unlinked repos, so its list
		// is auto-expanded on load (the org has none and stays collapsed).
		await expect(user_row.getByTestId("github-repos-toggle")).toContainText("hide repos");
		await expect(page.getByTestId("github-repos-expanded")).toBeVisible();

		// Disconnect confirm opens on the org row; cancelling mutates nothing.
		await clickWithRetry(
			page,
			() => org_row.getByRole("button", { name: "disconnect" }).click(),
			() => expect(page.getByTestId("github-disconnect-modal")).toBeVisible(),
		);
		const modal = page.getByRole("dialog");
		await expect(modal).toContainText("disconnect f0rbit-labs?");
		await modal.getByRole("button", { name: "cancel" }).click();
		await expect(page.getByTestId("github-disconnect-modal")).not.toBeVisible();
		await expect(org_row).toBeVisible();
	});

	test("the callback error banner renders from the query", async ({ page, context }) => {
		await inject_test_user(context);
		await page.goto("/account?github_error=not_org_admin");
		const banner = page.locator('[data-testid="github-callback-banner"][data-code="not_org_admin"]');
		await expect(banner).toBeVisible();
		await expect(banner).toContainText("org admin");
	});

	test("needs-you card: mark done completes the human task", async ({ page, context }) => {
		await inject_test_user(context);
		await page.goto("/todo");
		await page.waitForLoadState("networkidle");

		// D5-A: warning badge, 2-line instructions, the blocks line, mark done.
		// The /todo list also carries the mirrored cards' github provenance glyph (D6-A).
		await expect(page.locator(".ai-provenance--github").first()).toBeAttached();
		const card = page.locator('[data-testid="waiting-card"][data-kind="human_task"]');
		await expect(card).toContainText(E2E_TASK_HUMAN_TITLE);
		await expect(card.getByTestId("waiting-instructions")).toContainText(E2E_TASK_HUMAN_INSTRUCTIONS);
		await expect(card.getByTestId("waiting-blocks")).toContainText(E2E_TASK_HUMAN_BLOCKS_TITLE);

		await clickWithRetry(
			page,
			() => card.getByTestId("waiting-mark-done").click(),
			() => expect(card).toHaveCount(0),
		);

		// It stays gone after a reload — the completion went through the engine.
		await page.reload();
		await page.waitForLoadState("networkidle");
		await expect(page.locator('[data-testid="waiting-card"][data-kind="human_task"]')).toHaveCount(0);
	});
});
