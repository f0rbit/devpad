import { describe, expect, test } from "bun:test";
import { accountId, userId } from "@devpad/schema/media";
import { create_memory_backend } from "@f0rbit/corpus";
import {
	createFakeGitHub,
	createTestDb,
	devpadFactory,
	makeCtx,
	repoA,
	reset_at_epoch,
	seedPlatformAccount,
	seedProfile,
	timelinePlatforms,
} from "../../__tests__/github-fake";
import { processAccount } from "../../sync";
import { loadAccount } from "../../__tests__/github-fake";
import { connection, type RefreshAttempt } from "../connections";

const { categorize, strategy, aggregate, shouldRegen } = connection;

describe("connections pure functions", () => {
	describe("categorizeAccountsByPlatform", () => {
		test("empty array returns empty categories", () => {
			const result = categorize([]);
			expect(result.github).toEqual([]);
			expect(result.reddit).toEqual([]);
			expect(result.twitter).toEqual([]);
			expect(result.other).toEqual([]);
		});

		test("groups accounts by platform", () => {
			const accounts = [
				{ id: "1", platform: "github" },
				{ id: "2", platform: "reddit" },
				{ id: "3", platform: "twitter" },
				{ id: "4", platform: "github" },
				{ id: "5", platform: "bluesky" },
			];
			const result = categorize(accounts);
			expect(result.github).toEqual([
				{ id: "1", platform: "github" },
				{ id: "4", platform: "github" },
			]);
			expect(result.reddit).toEqual([{ id: "2", platform: "reddit" }]);
			expect(result.twitter).toEqual([{ id: "3", platform: "twitter" }]);
			expect(result.other).toEqual([{ id: "5", platform: "bluesky" }]);
		});

		test("all accounts in one platform", () => {
			const accounts = [
				{ id: "1", platform: "github" },
				{ id: "2", platform: "github" },
			];
			const result = categorize(accounts);
			expect(result.github.length).toBe(2);
			expect(result.reddit.length).toBe(0);
			expect(result.twitter.length).toBe(0);
			expect(result.other.length).toBe(0);
		});

		test("unknown platforms go to other", () => {
			const accounts = [
				{ id: "1", platform: "youtube" },
				{ id: "2", platform: "mastodon" },
			];
			const result = categorize(accounts);
			expect(result.other.length).toBe(2);
		});
	});

	describe("determineRefreshStrategy", () => {
		test("returns github for github platform", () => {
			expect(strategy("github")).toBe("github");
		});

		test("returns reddit for reddit platform", () => {
			expect(strategy("reddit")).toBe("reddit");
		});

		test("returns twitter for twitter platform", () => {
			expect(strategy("twitter")).toBe("twitter");
		});

		test("returns generic for unknown platforms", () => {
			expect(strategy("bluesky")).toBe("generic");
			expect(strategy("youtube")).toBe("generic");
			expect(strategy("mastodon")).toBe("generic");
			expect(strategy("")).toBe("generic");
		});
	});

	describe("aggregateRefreshResults", () => {
		test("empty attempts returns zeros", () => {
			const result = aggregate([]);
			expect(result.succeeded).toBe(0);
			expect(result.failed).toBe(0);
			expect(result.errors).toEqual([]);
		});

		test("all successes", () => {
			const attempts: RefreshAttempt[] = [
				{ accountId: "1", success: true },
				{ accountId: "2", success: true },
				{ accountId: "3", success: true },
			];
			const result = aggregate(attempts);
			expect(result.succeeded).toBe(3);
			expect(result.failed).toBe(0);
			expect(result.errors).toEqual([]);
		});

		test("all failures with errors", () => {
			const attempts: RefreshAttempt[] = [
				{ accountId: "1", success: false, error: "timeout" },
				{ accountId: "2", success: false, error: "auth expired" },
			];
			const result = aggregate(attempts);
			expect(result.succeeded).toBe(0);
			expect(result.failed).toBe(2);
			expect(result.errors).toEqual(["timeout", "auth expired"]);
		});

		test("mixed results", () => {
			const attempts: RefreshAttempt[] = [
				{ accountId: "1", success: true },
				{ accountId: "2", success: false, error: "rate limited" },
				{ accountId: "3", success: true },
				{ accountId: "4", success: false },
			];
			const result = aggregate(attempts);
			expect(result.succeeded).toBe(2);
			expect(result.failed).toBe(2);
			expect(result.errors).toEqual(["rate limited"]);
		});

		test("failure without error string is not included in errors array", () => {
			const attempts: RefreshAttempt[] = [{ accountId: "1", success: false }];
			const result = aggregate(attempts);
			expect(result.failed).toBe(1);
			expect(result.errors).toEqual([]);
		});
	});

	describe("shouldRegenerateTimeline", () => {
		test("returns false when succeeded is 0", () => {
			expect(shouldRegen(0)).toBe(false);
		});

		test("returns true when succeeded is greater than 0", () => {
			expect(shouldRegen(1)).toBe(true);
			expect(shouldRegen(5)).toBe(true);
			expect(shouldRegen(100)).toBe(true);
		});
	});
});

const USER = "user_conn_1";

// GitHub is synced once up front, so refresh-all's GitHub leg is an interval
// skip and the inline (devpad) leg is the only thing that regenerates.
const setupSynced = async (failing: ReadonlySet<string> = new Set()) => {
	const db = createTestDb();
	const backend = create_memory_backend();
	const fake = createFakeGitHub({
		username: "testuser",
		repos: [repoA()],
		rate_limit: { limit: 5000, start_remaining: 4990, reset_at: reset_at_epoch() },
	});
	await seedProfile(db, "prof_conn_1", USER);
	await seedPlatformAccount(db, { id: "gh1", profile_id: "prof_conn_1", platform: "github" });
	await seedPlatformAccount(db, { id: "dp1", profile_id: "prof_conn_1", platform: "devpad" });
	const ctx = makeCtx(db, backend, fake.provider, devpadFactory(failing));
	const synced = await processAccount(ctx, await loadAccount(db, "gh1", USER));
	if (!synced.ok) throw new Error("github seed sync failed");
	return { db, backend, fake, ctx };
};

describe("connection regen keeps every platform", () => {
	test("refreshAll counts real per-account results and regenerates the FULL timeline", async () => {
		const { backend, fake, ctx } = await setupSynced();
		const calls_before = fake.calls.length;

		const { result, backgroundTasks } = await connection.refreshAll(ctx, USER);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value).toMatchObject({ succeeded: 1, failed: 0, skipped: 0, total: 2, github_accounts: 1 });
		// The inline regen ran with only devpad freshly synced, yet GitHub items survive.
		expect(await timelinePlatforms(backend, USER)).toEqual(["devpad", "github"]);

		for (const task of backgroundTasks) await task();
		expect(fake.calls.length).toBe(calls_before);
		expect(await timelinePlatforms(backend, USER)).toEqual(["devpad", "github"]);
	});

	test("refreshAll reports a failing account as failed and does not regenerate", async () => {
		const { backend, ctx } = await setupSynced(new Set(["devpad_dp1"]));

		const { result } = await connection.refreshAll(ctx, USER);

		expect(result.ok && result.value).toMatchObject({ succeeded: 0, failed: 1, skipped: 0 });
		expect(await timelinePlatforms(backend, USER)).toEqual([]);
	});

	test("connection delete regen keeps the remaining platforms", async () => {
		const { backend, ctx } = await setupSynced();
		await connection.refreshAll(ctx, USER);

		const { result, backgroundTask } = await connection.delete(ctx, userId(USER), accountId("dp1"));
		expect(result.ok).toBe(true);
		if (backgroundTask) await backgroundTask();

		expect(await timelinePlatforms(backend, USER)).toEqual(["github"]);
	});
});
