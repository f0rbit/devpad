import { create_memory_backend } from "@f0rbit/corpus";
import { eq } from "drizzle-orm";
import { describe, expect, test } from "bun:test";
import { accounts } from "@devpad/schema/media";
import { processGitHubAccount } from "../cron/processors/github";
import { loadGitHubData } from "../platforms/github/timeline";
import { processAccount } from "../sync";
import {
	callsTo,
	createFakeGitHub,
	createTestDb,
	failingBackend,
	getRateLimitRow,
	latestSyncState,
	loadAccount,
	make_commit,
	make_pr,
	makeCtx,
	repoA,
	repoB,
	reset_at_epoch,
	seedAccount,
	storedCommits,
	storedPRs,
} from "./github-fake";

// ============================================================================
// Tests
// ============================================================================

describe("github sync quota (#163)", () => {
	test("no-change run: zero per-repo calls, previously-synced data preserved", async () => {
		const backend = create_memory_backend();
		const fake = createFakeGitHub({
			username: "testuser",
			repos: [repoA(), repoB()],
			rate_limit: { limit: 5000, start_remaining: 4990, reset_at: reset_at_epoch() },
		});

		const first = await processGitHubAccount(backend, "acc1", "token", fake.provider);
		expect(first.ok).toBe(true);
		expect(callsTo(fake.calls, "/repos/").length).toBeGreaterThan(0);

		const commitsAfterFirst = await storedCommits(backend, "acc1", "testuser", "repo-a");
		expect(commitsAfterFirst?.total_commits).toBe(2);

		fake.calls.length = 0;
		await Bun.sleep(10);
		const second = await processGitHubAccount(backend, "acc1", "token", fake.provider);
		expect(second.ok).toBe(true);

		expect(fake.calls.map((c) => c.path).toSorted()).toEqual(["/user", "/user/repos"]);

		if (second.ok) {
			expect(second.value.stats.repos_processed).toBe(0);
			expect(second.value.stats.repos_skipped).toBe(2);
			expect(second.value.stats.new_commits).toBe(0);
			expect(second.value.stats.new_prs).toBe(0);
		}

		const commitsAfterSecond = await storedCommits(backend, "acc1", "testuser", "repo-a");
		expect(commitsAfterSecond?.total_commits).toBe(2);
		expect(commitsAfterSecond?.commits.map((c) => c.sha)).toContain("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");

		const timeline = await loadGitHubData(backend, "acc1");
		expect(timeline.commits.length).toBe(3);
		expect(new Set(timeline.commits.map((c) => c.repo_name))).toEqual(new Set(["testuser/repo-a", "testuser/repo-b"]));

		const state = await latestSyncState(backend, "acc1");
		expect(state?.repos["testuser/repo-a"]?.synced_at).toBeTruthy();
		expect(state?.repos["testuser/repo-b"]?.synced_at).toBeTruthy();
	});

	test("one-repo-changed run: calls only for that repo, since passed, PRs early-stopped, merge dedupes", async () => {
		const backend = create_memory_backend();
		const repo_a = repoA();
		const fake = createFakeGitHub({
			username: "testuser",
			repos: [repo_a, repoB()],
			rate_limit: { limit: 5000, start_remaining: 4990, reset_at: reset_at_epoch() },
		});

		const first = await processGitHubAccount(backend, "acc1", "token", fake.provider);
		expect(first.ok).toBe(true);
		if (!first.ok) return;

		const state = await latestSyncState(backend, "acc1");
		const synced_at = state?.repos["testuser/repo-a"]?.synced_at;
		expect(synced_at).toBeTruthy();

		// Mutate repo A between runs: new push (new commit), PR 1 closed + updated,
		// brand-new PR 4. PR 2 stays untouched (older than the last sync).
		repo_a.pushed_at = "2026-02-01T00:00:00Z";
		const later = new Date(Date.now() + 60_000).toISOString();
		repo_a.commits.push(make_commit("dddddddddddddddddddddddddddddddddddddddd", later));
		const updated_pr1 = { ...repo_a.pulls[0], state: "closed" as const, updated_at: later };
		repo_a.pulls = [updated_pr1, make_pr(4, later), repo_a.pulls[1]];
		repo_a.pr_commits["4"] = ["dddddddddddddddddddddddddddddddddddddddd"];

		fake.calls.length = 0;
		await Bun.sleep(10);
		const second = await processGitHubAccount(backend, "acc1", "token", fake.provider);
		expect(second.ok).toBe(true);

		const calledRepos = new Set(
			fake.calls.flatMap((c) => c.path.match(/\/repos\/([^/]+)\/([^/]+)/) ?? []).filter((p) => p.startsWith("repo-")),
		);
		expect(calledRepos.has("repo-a")).toBe(true);
		expect(calledRepos.has("repo-b")).toBe(false);

		const commits_calls = callsTo(fake.calls, "/repos/testuser/repo-a/commits");
		expect(commits_calls.length).toBe(1);
		expect(commits_calls[0]?.params.since).toBe(synced_at);

		const pr_commit_paths = callsTo(fake.calls, "/pulls/").map((c) => c.path);
		expect(pr_commit_paths).toContain("/repos/testuser/repo-a/pulls/4/commits");
		expect(pr_commit_paths).toContain("/repos/testuser/repo-a/pulls/1/commits");
		expect(pr_commit_paths).not.toContain("/repos/testuser/repo-a/pulls/2/commits");

		const commits = await storedCommits(backend, "acc1", "testuser", "repo-a");
		expect(commits?.total_commits).toBe(3);
		const shas = commits?.commits.map((c) => c.sha) ?? [];
		expect(new Set(shas).size).toBe(3);
		expect(shas).toContain("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
		expect(shas).toContain("dddddddddddddddddddddddddddddddddddddddd");

		const prs = await storedPRs(backend, "acc1", "testuser", "repo-a");
		expect(prs?.total_prs).toBe(3);
		const pr_by_number = new Map((prs?.pull_requests ?? []).map((p) => [p.number, p]));
		expect(pr_by_number.get(1)?.state).toBe("closed");
		expect(pr_by_number.get(2)?.state).toBe("open");
		expect(pr_by_number.get(4)?.commit_shas).toEqual(["dddddddddddddddddddddddddddddddddddddddd"]);

		const timeline = await loadGitHubData(backend, "acc1");
		expect(timeline.commits.length).toBe(4);
		expect(timeline.prs.length).toBe(3);

		const state2 = await latestSyncState(backend, "acc1");
		expect(state2?.repos["testuser/repo-a"]?.pushed_at).toBe("2026-02-01T00:00:00Z");
		expect(state2?.repos["testuser/repo-b"]?.synced_at).toBeTruthy();
	});

	test("quota reserve: mid-run stop saves partial progress, next run before reset makes zero calls", async () => {
		const db = createTestDb();
		const backend = create_memory_backend();
		await seedAccount(db, "acc1");

		// cost 250/call, sequential fetch (concurrency 1) for deterministic call
		// ordering: /user(1650) → /user/repos(1400) → branches(1150) → commits(900)
		// → reserve hit → pulls skipped, repo-b never started.
		const fake = createFakeGitHub({
			username: "testuser",
			repos: [repoA(), repoB()],
			rate_limit: { limit: 5000, start_remaining: 1900, reset_at: reset_at_epoch(), cost_per_call: 250 },
			provider_config: { concurrency: 1 },
		});
		const ctx = makeCtx(db, backend, fake.provider);

		const snapshot1 = await processAccount(ctx, await loadAccount(db, "acc1"));
		expect(snapshot1.ok && snapshot1.value.status).toBe("synced");

		const row1 = await getRateLimitRow(db, "acc1");
		expect(row1?.remaining).toBe(900);
		expect(row1?.limit_total).toBe(5000);
		expect(row1?.reset_at).toBeTruthy();
		expect(row1?.consecutive_failures).toBe(0);

		// Partial progress saved: repo-a commits merged into its store.
		const commits = await storedCommits(backend, "acc1", "testuser", "repo-a");
		expect(commits?.total_commits).toBeGreaterThan(0);

		// State NOT advanced for the interrupted repo — next run must refetch it.
		const state = await latestSyncState(backend, "acc1");
		expect(state?.repos["testuser/repo-a"]).toBeUndefined();

		const calls_before = fake.calls.length;
		const snapshot2 = await processAccount(ctx, await loadAccount(db, "acc1"));
		expect(snapshot2.ok && snapshot2.value).toEqual({ status: "skipped", reason: "rate_limited" });
		expect(fake.calls.length).toBe(calls_before);
	});

	test("403 rate-limit mid-run: stops, records reset, circuit breaker not tripped", async () => {
		const db = createTestDb();
		const backend = create_memory_backend();
		await seedAccount(db, "acc1");

		const fake = createFakeGitHub({
			username: "testuser",
			repos: [repoA(), repoB()],
			rate_limit: { limit: 5000, start_remaining: 4990, reset_at: reset_at_epoch() },
			fail_on: (call) => call.path.endsWith("/pulls"),
			provider_config: { concurrency: 1 },
		});
		const ctx = makeCtx(db, backend, fake.provider);

		const snapshot = await processAccount(ctx, await loadAccount(db, "acc1"));
		expect(snapshot.ok && snapshot.value.status).toBe("synced");

		const row = await getRateLimitRow(db, "acc1");
		expect(row?.remaining).toBe(0);
		expect(row?.reset_at).toBeTruthy();
		expect(row?.consecutive_failures).toBe(0);
		expect(row?.circuit_open_until).toBeNull();

		const commits = await storedCommits(backend, "acc1", "testuser", "repo-a");
		expect(commits?.total_commits).toBe(2);

		const calls_before = fake.calls.length;
		const snapshot2 = await processAccount(ctx, await loadAccount(db, "acc1"));
		expect(snapshot2.ok && snapshot2.value).toEqual({ status: "skipped", reason: "rate_limited" });
		expect(fake.calls.length).toBe(calls_before);
	});

	test("403 on first request: fetch fails with rate_limited, reset recorded, not a generic failure", async () => {
		const db = createTestDb();
		const backend = create_memory_backend();
		await seedAccount(db, "acc1");

		const fake = createFakeGitHub({
			username: "testuser",
			repos: [repoA(), repoB()],
			rate_limit: { limit: 5000, start_remaining: 0, reset_at: reset_at_epoch() },
		});
		fake.startFailing();
		const ctx = makeCtx(db, backend, fake.provider);

		const snapshot = await processAccount(ctx, await loadAccount(db, "acc1"));
		expect(snapshot.ok).toBe(false);
		if (!snapshot.ok) expect(snapshot.error.retry_after_seconds).toBeGreaterThan(0);

		const row = await getRateLimitRow(db, "acc1");
		expect(row?.remaining).toBe(0);
		expect(row?.reset_at).toBeTruthy();
		expect(row?.consecutive_failures).toBe(0);
		expect(row?.circuit_open_until).toBeNull();
	});

	test("30-minute interval: second run within 30 minutes makes zero GitHub calls", async () => {
		const db = createTestDb();
		const backend = create_memory_backend();
		await seedAccount(db, "acc1");

		const fake = createFakeGitHub({
			username: "testuser",
			repos: [repoA(), repoB()],
			rate_limit: { limit: 5000, start_remaining: 4990, reset_at: reset_at_epoch() },
		});
		const ctx = makeCtx(db, backend, fake.provider);

		const first = await processAccount(ctx, await loadAccount(db, "acc1"));
		expect(first.ok && first.value.status).toBe("synced");
		const calls_after_first = fake.calls.length;
		expect(calls_after_first).toBeGreaterThan(0);

		const second = await processAccount(ctx, await loadAccount(db, "acc1"));
		expect(second.ok && second.value).toEqual({ status: "skipped", reason: "interval" });
		expect(fake.calls.length).toBe(calls_after_first);

		await db
			.update(accounts)
			.set({ last_fetched_at: new Date(Date.now() - 31 * 60 * 1000).toISOString() })
			.where(eq(accounts.id, "acc1"));
		const third = await processAccount(ctx, await loadAccount(db, "acc1"));
		expect(third.ok && third.value.status).toBe("synced");
		expect(fake.calls.length).toBeGreaterThan(calls_after_first);
	});
});

describe("github sync store errors are surfaced, never a cold sync", () => {
	test("meta read failure: processGitHubAccount returns store_failed and makes zero GitHub calls", async () => {
		const inner = create_memory_backend();
		const fake = createFakeGitHub({
			username: "testuser",
			repos: [repoA()],
			rate_limit: { limit: 5000, start_remaining: 4990, reset_at: reset_at_epoch() },
		});
		const first = await processGitHubAccount(inner, "acc1", "token", fake.provider);
		expect(first.ok).toBe(true);

		const backend = failingBackend(inner, { get_latest: (id) => id.endsWith("/meta") });
		fake.calls.length = 0;
		const second = await processGitHubAccount(backend, "acc1", "token", fake.provider);

		expect(second.ok).toBe(false);
		if (!second.ok) expect(second.error.kind).toBe("store_failed");
		expect(fake.calls.length).toBe(0);
		expect((await storedCommits(inner, "acc1", "testuser", "repo-a"))?.total_commits).toBe(2);
	});

	test("commit store read failure: no overwrite of history, sync_state not advanced for that repo", async () => {
		const inner = create_memory_backend();
		const repo_a = repoA();
		const fake = createFakeGitHub({
			username: "testuser",
			repos: [repo_a, repoB()],
			rate_limit: { limit: 5000, start_remaining: 4990, reset_at: reset_at_epoch() },
		});
		expect((await processGitHubAccount(inner, "acc1", "token", fake.provider)).ok).toBe(true);
		const before = await latestSyncState(inner, "acc1");

		repo_a.pushed_at = "2026-02-01T00:00:00Z";
		repo_a.commits.push(
			make_commit("dddddddddddddddddddddddddddddddddddddddd", new Date(Date.now() + 60_000).toISOString()),
		);

		const backend = failingBackend(inner, { get_latest: (id) => id.includes("/commits/testuser/repo-a") });
		await Bun.sleep(10);
		const second = await processGitHubAccount(backend, "acc1", "token", fake.provider);
		expect(second.ok).toBe(true);
		if (second.ok) expect(second.value.stats.repos_failed).toBe(1);

		// History intact (the incremental fetch was NOT written over an unread store).
		const commits = await storedCommits(inner, "acc1", "testuser", "repo-a");
		expect(commits?.total_commits).toBe(2);
		// repo-a keeps its old state, so the next healthy run refetches it.
		const after = await latestSyncState(inner, "acc1");
		expect(after?.repos["testuser/repo-a"]).toEqual(before?.repos["testuser/repo-a"]);
	});

	test("meta put failure: the account result is an error, not a silently empty version", async () => {
		const backend = failingBackend(create_memory_backend(), { put: (id) => id.endsWith("/meta") });
		const fake = createFakeGitHub({
			username: "testuser",
			repos: [repoA()],
			rate_limit: { limit: 5000, start_remaining: 4990, reset_at: reset_at_epoch() },
		});
		const result = await processGitHubAccount(backend, "acc1", "token", fake.provider);
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.kind).toBe("store_failed");
	});
});
