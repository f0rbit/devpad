import { describe, expect, test } from "bun:test";
import { github_installation, github_repo_sync, task_issue } from "@devpad/schema/database/schema";
import type { Database } from "@devpad/schema/database/types";
import { eq, isNull } from "drizzle-orm";
import { InMemoryGitHubAppProvider, in_memory_state, type GitHubIssue, type OnRate } from "../app-provider.js";
import { rate_recorder, reconcile_single_repo, reconcile_tick } from "../reconcile.js";
import { create_test_db, seed_installation, seed_mapped_project } from "./helpers.js";

const NOW = Date.parse("2026-12-14T12:00:00Z");
const clock = () => NOW;

const make_github_issue = (overrides: Partial<GitHubIssue> & Pick<GitHubIssue, "number" | "id">): GitHubIssue => ({
	node_id: `I_${String(overrides.id)}`,
	title: `Issue ${String(overrides.number)}`,
	body: "body",
	state: "open",
	state_reason: null,
	labels: [],
	user: { login: "octocat" },
	author_login: "octocat",
	author_association: "CONTRIBUTOR",
	comments: 0,
	html_url: `https://github.test.invalid/acme/widgets/issues/${String(overrides.number)}`,
	updated_at: "2026-12-14T11:00:00Z",
	closed_at: null,
	is_pull_request: false,
	...overrides,
});

/** Provider seeded with `count` open issues (+ `closed` closed ones) on one repo. */
const provider_with_issues = (
	installation_id: number,
	repo: string,
	count: number,
	options: { closed?: number; pull_requests?: number } = {},
	on_rate?: OnRate,
): InMemoryGitHubAppProvider => {
	const provider = new InMemoryGitHubAppProvider({ state: in_memory_state(), clock, ...(on_rate ? { on_rate } : {}) });
	provider.state.installations.set(installation_id, {
		id: installation_id,
		account: { id: 77, login: "acme", type: "User" },
		repository_selection: "all",
		permissions: {},
		suspended_at: null,
	});
	const issues: GitHubIssue[] = [];
	for (let i = 1; i <= count; i++) {
		issues.push(make_github_issue({ id: 700000 + i, number: i, updated_at: "2026-12-14T11:00:00Z" }));
	}
	for (let i = 0; i < (options.closed ?? 0); i++) {
		issues.push(
			make_github_issue({
				id: 720000 + i,
				number: count + i + 1,
				state: "closed",
				closed_at: "2026-12-13T00:00:00Z",
			}),
		);
	}
	for (let i = 0; i < (options.pull_requests ?? 0); i++) {
		issues.push(
			make_github_issue({
				id: 730000 + i,
				number: count + (options.closed ?? 0) + i + 1,
				is_pull_request: true,
			}),
		);
	}
	provider.state.issues.set(repo, issues);
	return provider;
};

const seed_sync = async (
	db: Database,
	installation_id: number,
	repo_id: number,
	repo: string,
	project_id: string | null,
) => {
	await db.insert(github_repo_sync).values({ repo_id, installation_id, repo, project_id });
};

const open_mirror_count = async (db: Database) => {
	const rows = await db.select().from(task_issue).where(isNull(task_issue.detached_at));
	return rows.length;
};

const install_due = async (db: Database, installation_id: number) => {
	await db
		.update(github_repo_sync)
		.set({ last_reconciled_at: null })
		.where(eq(github_repo_sync.installation_id, installation_id));
};

const set_rate = async (
	db: Database,
	installation_id: number,
	rate: { remaining: number; limit: number; reset_at: string | null },
) => {
	await db
		.update(github_installation)
		.set({ rate_remaining: rate.remaining, rate_limit: rate.limit, rate_reset_at: rate.reset_at })
		.where(eq(github_installation.installation_id, installation_id));
};

const fresh_rate = (reset_in_seconds: number) => ({
	remaining: 500,
	limit: 5000,
	reset_at: new Date(NOW + reset_in_seconds * 1000).toISOString(),
});

describe("reconcile_tick — reserve", () => {
	test("an installation under 20% remaining with a future reset is skipped; others proceed", async () => {
		const db = create_test_db();
		const skipped = await seed_mapped_project(db, {});
		const active = await seed_mapped_project(db, {});
		await seed_sync(db, skipped.installation.installation_id, 5101, "acme/skipped", skipped.project.id);
		await seed_sync(db, active.installation.installation_id, 5102, "acme/active", active.project.id);

		const provider = new InMemoryGitHubAppProvider({ state: in_memory_state(), clock });
		for (const [id, repo] of [
			[skipped.installation.installation_id, "acme/skipped"],
			[active.installation.installation_id, "acme/active"],
		] as const) {
			provider.state.installations.set(id, {
				id,
				account: { id: id, login: "acme", type: "User" },
				repository_selection: "all",
				permissions: {},
				suspended_at: null,
			});
			provider.state.issues.set(repo, [make_github_issue({ id: 800000 + id, number: 1 })]);
		}
		await set_rate(db, skipped.installation.installation_id, fresh_rate(1800));
		await set_rate(db, active.installation.installation_id, {
			remaining: 4500,
			limit: 5000,
			reset_at: fresh_rate(1800).reset_at,
		});
		await install_due(db, skipped.installation.installation_id);
		await install_due(db, active.installation.installation_id);

		const sink = rate_recorder(db);
		const run = await reconcile_tick(db, provider, new Date(NOW), sink);
		if (!run.ok) throw run.error;

		expect(run.value.skipped_installations).toBe(1);
		expect(provider.calls.filter((c) => c.installation_id === skipped.installation.installation_id)).toHaveLength(0);
		expect(provider.calls.filter((c) => c.installation_id === active.installation.installation_id)).toHaveLength(1);
		// the active tenant's mirror exists; the skipped tenant's doesn't
		const skipped_mirrors = await open_mirror_count(db);
		expect(skipped_mirrors).toBe(1);
	});

	test("a stale low rate (reset in the past) is NOT skipped", async () => {
		const db = create_test_db();
		const { installation, project } = await seed_mapped_project(db, {});
		await seed_sync(db, installation.installation_id, 5111, "acme/widgets", project.id);
		const provider = provider_with_issues(installation.installation_id, "acme/widgets", 1);
		await set_rate(db, installation.installation_id, {
			remaining: 0,
			limit: 5000,
			reset_at: new Date(NOW - 1000).toISOString(),
		});
		await install_due(db, installation.installation_id);

		const sink = rate_recorder(db);
		const run = await reconcile_tick(db, provider, new Date(NOW), sink);
		if (!run.ok) throw run.error;
		expect(run.value.skipped_installations).toBe(0);
		expect(provider.count("issues_list")).toBe(1);
	});
});

describe("reconcile_tick — fairness", () => {
	test("at most 5 repos per installation per tick; the rest stay due", async () => {
		const db = create_test_db();
		const { installation, project } = await seed_mapped_project(db, {});
		const installation_id = installation.installation_id;
		const repo_ids = [5201, 5202, 5203, 5204, 5205, 5206, 5207];
		for (const repo_id of repo_ids) {
			await seed_sync(db, installation_id, repo_id, "acme/widgets", project.id);
		}
		const provider = provider_with_issues(installation_id, "acme/widgets", 1);

		const sink = rate_recorder(db);
		const run = await reconcile_tick(db, provider, new Date(NOW), sink);
		if (!run.ok) throw run.error;

		expect(run.value.repos_reconciled).toBe(5);
		expect(provider.count("issues_list")).toBe(5);
		const remaining_due = await db
			.select()
			.from(github_repo_sync)
			.where(eq(github_repo_sync.installation_id, installation_id));
		expect(remaining_due.filter((r) => r.last_reconciled_at === null)).toHaveLength(2);
	});

	test("installations are served round-robin, oldest-first within each", async () => {
		const db = create_test_db();
		const a = await seed_mapped_project(db, {});
		const b = await seed_mapped_project(db, {});
		await seed_sync(db, a.installation.installation_id, 5301, "acme/widgets", a.project.id);
		await seed_sync(db, a.installation.installation_id, 5302, "acme/widgets", a.project.id);
		await seed_sync(db, b.installation.installation_id, 5401, "acme/widgets", b.project.id);

		// make A's repos older than B's, so the first tick takes A's oldest first
		await db
			.update(github_repo_sync)
			.set({ last_reconciled_at: "2026-12-14T10:00:00Z" })
			.where(eq(github_repo_sync.installation_id, a.installation.installation_id));
		await db
			.update(github_repo_sync)
			.set({ last_reconciled_at: "2026-12-14T10:30:00Z" })
			.where(eq(github_repo_sync.installation_id, b.installation.installation_id));

		const provider = provider_with_issues(a.installation.installation_id, "acme/widgets", 1);
		provider.state.installations.set(b.installation.installation_id, {
			id: b.installation.installation_id,
			account: { id: 78, login: "beta", type: "User" },
			repository_selection: "all",
			permissions: {},
			suspended_at: null,
		});
		provider.state.issues.set("acme/widgets", [make_github_issue({ id: 810001, number: 1 })]);

		const sink = rate_recorder(db);
		const run = await reconcile_tick(db, provider, new Date(NOW), sink);
		if (!run.ok) throw run.error;
		expect(run.value.repos_reconciled).toBe(3);
		const per_installation = provider.calls
			.filter((c) => c.method === "issues_list")
			.reduce<Map<number, number>>((acc, call) => {
				acc.set(call.installation_id ?? 0, (acc.get(call.installation_id ?? 0) ?? 0) + 1);
				return acc;
			}, new Map());
		expect(per_installation.get(a.installation.installation_id)).toBe(2);
		expect(per_installation.get(b.installation.installation_id)).toBe(1);
	});
});

describe("reconcile_tick — ETag sweep", () => {
	test("an unchanged ETag costs 1 call and 0 writes", async () => {
		const db = create_test_db();
		const { installation, project } = await seed_mapped_project(db, {});
		const installation_id = installation.installation_id;
		await seed_sync(db, installation_id, 5501, "acme/widgets", project.id);
		const provider = provider_with_issues(installation_id, "acme/widgets", 2);

		const sink = rate_recorder(db);
		const first = await reconcile_tick(db, provider, new Date(NOW), sink);
		if (!first.ok) throw first.error;
		// the repo has never been reconciled: it BACKFILLS first (open-only)
		expect(first.value.issues_upserted).toBe(2);
		expect(provider.count("issues_list")).toBe(1);

		// second tick, 61 minutes later: the backfill is done, so the sweep
		// runs and establishes the ETag (a 200 that mirrors no-ops)
		const second = await reconcile_tick(db, provider, new Date(NOW + 61 * 60 * 1000), sink);
		if (!second.ok) throw second.error;
		expect(provider.count("issues_list")).toBe(2);
		expect(second.value.issues_upserted).toBe(0);
		expect(second.value.not_modified).toBe(0);

		// third tick: nothing changed since the sweep's ETag — 1 call, 0 writes
		const third = await reconcile_tick(db, provider, new Date(NOW + 122 * 60 * 1000), sink);
		if (!third.ok) throw third.error;
		expect(provider.count("issues_list")).toBe(3);
		expect(third.value.not_modified).toBe(1);
		expect(third.value.issues_upserted).toBe(0);
		expect(await open_mirror_count(db)).toBe(2);
	});

	test("unmapped repos only maintain open_count (no mirrors)", async () => {
		const db = create_test_db();
		const { installation } = await seed_mapped_project(db, {});
		const installation_id = installation.installation_id;
		await seed_sync(db, installation_id, 5601, "acme/widgets", null);
		const provider = provider_with_issues(installation_id, "acme/widgets", 3, { closed: 2 });

		const sink = rate_recorder(db);
		const run = await reconcile_tick(db, provider, new Date(NOW), sink);
		if (!run.ok) throw run.error;
		expect(await open_mirror_count(db)).toBe(0);
		const rows = await db.select().from(github_repo_sync).where(eq(github_repo_sync.repo_id, 5601));
		expect(rows[0]?.open_count).toBe(3);
		expect(rows[0]?.backfilled_at).toBeNull();

		// and an unchanged ETag on the unmapped repo is also a 304 no-op
		const second = await reconcile_tick(db, provider, new Date(NOW + 61 * 60 * 1000), sink);
		if (!second.ok) throw second.error;
		expect(second.value.not_modified).toBe(1);
	});

	test("pull requests are dropped everywhere", async () => {
		const db = create_test_db();
		const { installation, project } = await seed_mapped_project(db, {});
		const installation_id = installation.installation_id;
		await seed_sync(db, installation_id, 5701, "acme/widgets", project.id);
		const provider = provider_with_issues(installation_id, "acme/widgets", 2, { pull_requests: 3 });

		const sink = rate_recorder(db);
		const run = await reconcile_tick(db, provider, new Date(NOW), sink);
		if (!run.ok) throw run.error;
		expect(run.value.issues_upserted).toBe(2);
		expect(await open_mirror_count(db)).toBe(2);
	});
});

describe("reconcile_tick — backfill", () => {
	test("a newly linked repo backfills open issues only, resumably across ticks", async () => {
		const db = create_test_db();
		const { installation, project } = await seed_mapped_project(db, {});
		const installation_id = installation.installation_id;
		await seed_sync(db, installation_id, 5801, "acme/widgets", project.id);
		// 305 open (page 4 exists with 5) + 2 closed + 1 PR — only the open ones mirror
		const provider = provider_with_issues(installation_id, "acme/widgets", 305, { closed: 2, pull_requests: 1 });

		const sink = rate_recorder(db);
		const tick_one = await reconcile_tick(db, provider, new Date(NOW), sink);
		if (!tick_one.ok) throw tick_one.error;
		expect(tick_one.value.issues_upserted).toBe(300);
		expect(tick_one.value.backfills_completed).toBe(0);

		let rows = await db.select().from(github_repo_sync).where(eq(github_repo_sync.repo_id, 5801));
		expect(rows[0]?.backfill_page).toBe(4);
		expect(rows[0]?.backfilled_at).toBeNull();
		expect(rows[0]?.open_count).toBe(300);
		expect(await open_mirror_count(db)).toBe(300);

		// the second tick resumes at page 4 and finishes
		const tick_two = await reconcile_tick(db, provider, new Date(NOW + 61 * 60 * 1000), sink);
		if (!tick_two.ok) throw tick_two.error;
		expect(tick_two.value.issues_upserted).toBe(5);
		expect(tick_two.value.backfills_completed).toBe(1);

		rows = await db.select().from(github_repo_sync).where(eq(github_repo_sync.repo_id, 5801));
		expect(rows[0]?.backfilled_at).not.toBeNull();
		expect(rows[0]?.backfill_page).toBeNull();
		expect(await open_mirror_count(db)).toBe(305);

		// closed issues were never mirrored: numbers 306/307 have no mirror row
		const closed_mirrors = await db.select().from(task_issue).where(eq(task_issue.number, 306));
		expect(closed_mirrors).toHaveLength(0);

		// after backfill the repo sweeps incrementally (page-1 list again)
		const tick_three = await reconcile_tick(db, provider, new Date(NOW + 122 * 60 * 1000), sink);
		if (!tick_three.ok) throw tick_three.error;
		expect(provider.count("issues_list")).toBe(3 + 1 + 1); // 3 backfill pages + finish page + sweep
	});

	test("a provider failure mid-backfill keeps the cursor for the next tick", async () => {
		const db = create_test_db();
		const { installation, project } = await seed_mapped_project(db, {});
		const installation_id = installation.installation_id;
		await seed_sync(db, installation_id, 5901, "acme/widgets", project.id);
		const provider = provider_with_issues(installation_id, "acme/widgets", 150);
		provider.failure = { kind: "internal", status: 500, message: "boom" };

		const sink = rate_recorder(db);
		const run = await reconcile_tick(db, provider, new Date(NOW), sink);
		if (!run.ok) throw run.error;
		expect(run.value.failures).toBe(1);

		const rows = await db.select().from(github_repo_sync).where(eq(github_repo_sync.repo_id, 5901));
		expect(rows[0]?.backfill_page).toBeNull(); // never advanced
		expect(rows[0]?.backfilled_at).toBeNull();
		expect(await open_mirror_count(db)).toBe(0);

		provider.failure = undefined;
		const retry = await reconcile_tick(db, provider, new Date(NOW + 61 * 60 * 1000), sink);
		if (!retry.ok) throw retry.error;
		expect(retry.value.issues_upserted).toBe(150);
		const after = await db.select().from(github_repo_sync).where(eq(github_repo_sync.repo_id, 5901));
		expect(after[0]?.backfilled_at).not.toBeNull();
	});
});

describe("rate_recorder + reconcile_single_repo", () => {
	test("the recorder persists the rate triple onto the installation row", async () => {
		const db = create_test_db();
		const { installation, project } = await seed_mapped_project(db, {});
		const installation_id = installation.installation_id;
		await seed_sync(db, installation_id, 6001, "acme/widgets", project.id);
		const sink = rate_recorder(db);
		const provider = provider_with_issues(installation_id, "acme/widgets", 1, {}, sink.on_rate);

		const run = await reconcile_single_repo(db, provider, 6001, new Date(NOW), sink);
		if (!run.ok) throw run.error;
		expect(run.value.issues_upserted).toBe(1);

		const rows = await db
			.select()
			.from(github_installation)
			.where(eq(github_installation.installation_id, installation_id));
		expect(rows[0]?.rate_remaining).toBe(4999);
		expect(rows[0]?.rate_limit).toBe(5000);
		expect(rows[0]?.rate_reset_at).toBe(new Date((Math.floor(NOW / 1000) + 3600) * 1000).toISOString());
	});

	test("an unknown repo_id is a typed not_found; a suspended installation refuses", async () => {
		const db = create_test_db();
		const provider = provider_with_issues(910300, "acme/widgets", 1);

		const missing = await reconcile_single_repo(db, provider, 60404, new Date(NOW));
		expect(missing.ok).toBe(false);

		const { installation, project } = await seed_mapped_project(db, {});
		await seed_sync(db, installation.installation_id, 6101, "acme/widgets", project.id);
		await db
			.update(github_installation)
			.set({ suspended_at: new Date().toISOString() })
			.where(eq(github_installation.installation_id, installation.installation_id));
		const suspended = await reconcile_single_repo(db, provider, 6101, new Date(NOW));
		expect(suspended.ok).toBe(false);
		expect(provider.count("issues_list")).toBe(0);
	});

	test("an unclaimed installation's repos never reconcile", async () => {
		const db = create_test_db();
		await seed_installation(db, { installation_id: 910400, user_id: null });
		const provider = provider_with_issues(910400, "acme/widgets", 1);
		// a sync row with a project would only exist if claimed; unclaimed rows have project_id null
		await seed_sync(db, 910400, 6201, "acme/widgets", null);

		const sink = rate_recorder(db);
		const run = await reconcile_tick(db, provider, new Date(NOW), sink);
		if (!run.ok) throw run.error;
		expect(run.value.repos_reconciled).toBe(0);
		expect(provider.count("issues_list")).toBe(0);
	});
});
