import { describe, expect, test } from "bun:test";
import { create_memory_backend } from "@f0rbit/corpus";
import { handleCron } from "../cron";
import { store } from "../storage";
import { regenerateUserTimeline } from "../sync";
import {
	createFakeGitHub,
	createTestDb,
	devpadFactory,
	failingBackend,
	latestMetaVersion,
	latestTimeline,
	makeCtx,
	repoA,
	repoB,
	reset_at_epoch,
	seedPlatformAccount,
	seedProfile,
	storedCommits,
	storedPRs,
	timelinePlatforms,
} from "./github-fake";

const USER = "user_cron_1";

const setup = async (failing: ReadonlySet<string> = new Set()) => {
	const db = createTestDb();
	const backend = create_memory_backend();
	const fake = createFakeGitHub({
		username: "testuser",
		repos: [repoA(), repoB()],
		rate_limit: { limit: 5000, start_remaining: 4990, reset_at: reset_at_epoch() },
	});
	await seedProfile(db, "prof_cron_1", USER);
	await seedPlatformAccount(db, { id: "gh1", profile_id: "prof_cron_1", platform: "github" });
	await seedPlatformAccount(db, { id: "dp1", profile_id: "prof_cron_1", platform: "devpad" });
	const ctx = makeCtx(db, backend, fake.provider, devpadFactory(failing));
	return { db, backend, fake, ctx };
};

const githubCalls = (calls: Array<{ path: string }>): number => calls.length;

describe("handleCron orchestration", () => {
	test("first tick writes meta/commit/PR stores and a full timeline with real lineage", async () => {
		const { backend, ctx } = await setup();

		const result = await handleCron(ctx);

		expect(result.processed_accounts).toBe(2);
		expect(result.skipped_accounts).toBe(0);
		expect(result.failed_accounts).toEqual([]);
		expect(result.updated_users).toEqual([USER]);
		expect(result.timelines_generated).toBe(1);
		expect(result.failed_timelines).toEqual([]);

		expect((await storedCommits(backend, "gh1", "testuser", "repo-a"))?.total_commits).toBe(2);
		expect((await storedPRs(backend, "gh1", "testuser", "repo-a"))?.total_prs).toBe(2);
		const meta_version = await latestMetaVersion(backend, "gh1");
		expect(meta_version).not.toBeNull();

		expect(await timelinePlatforms(backend, USER)).toEqual(["devpad", "github"]);

		// Lineage parents are the versions corpus actually holds — no fabricated timestamps.
		const timeline = await latestTimeline(backend, USER);
		const parents = timeline?.meta.parents ?? [];
		expect(parents).toContainEqual({ store_id: store.id.github.meta("gh1"), version: meta_version, role: "source" });
		const raw = store.raw(backend, "devpad", "dp1");
		if (!raw.ok) throw new Error("raw store");
		const raw_latest = await raw.value.store.get_latest();
		if (!raw_latest.ok) throw new Error("raw snapshot");
		expect(parents).toContainEqual({
			store_id: store.id.raw("devpad", "dp1"),
			version: raw_latest.value.meta.version,
			role: "source",
		});
	});

	test("second tick inside 30 minutes makes zero GitHub calls and counts github as skipped", async () => {
		const { fake, ctx } = await setup();
		await handleCron(ctx);
		const calls_after_first = githubCalls(fake.calls);
		expect(calls_after_first).toBeGreaterThan(0);

		const second = await handleCron(ctx);

		expect(githubCalls(fake.calls)).toBe(calls_after_first);
		expect(second.skipped_accounts).toBe(1);
		expect(second.processed_accounts).toBe(1);
	});

	test("a failing account is reported in failed_accounts, not as skipped or processed-ok", async () => {
		const { backend, ctx } = await setup(new Set(["devpad_dp1"]));

		const result = await handleCron(ctx);

		expect(result.failed_accounts).toEqual(["dp1"]);
		expect(result.processed_accounts).toBe(2);
		expect(result.skipped_accounts).toBe(0);
		expect(result.timelines_generated).toBe(1);
		expect(await timelinePlatforms(backend, USER)).toEqual(["github"]);
	});
});

describe("regenerateUserTimeline", () => {
	test("concurrent regens both write a complete timeline (last writer wins benignly)", async () => {
		const { backend, ctx } = await setup();
		await handleCron(ctx);

		const [a, b] = await Promise.all([regenerateUserTimeline(ctx, USER), regenerateUserTimeline(ctx, USER)]);

		expect(a.ok && b.ok).toBe(true);
		expect(await timelinePlatforms(backend, USER)).toEqual(["devpad", "github"]);
	});

	test("a store read failure aborts the regen and keeps the previous timeline", async () => {
		const { db, backend, fake } = await setup();
		await handleCron(makeCtx(db, backend, fake.provider, devpadFactory()));
		const before = await latestTimeline(backend, USER);

		const broken = failingBackend(backend, { get_latest: (id) => id === store.id.raw("devpad", "dp1") });
		const result = await regenerateUserTimeline({ db, backend: broken }, USER);

		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.kind).toBe("store_error");
		const after = await latestTimeline(backend, USER);
		expect(after?.meta.version).toBe(before?.meta.version);
	});
});
