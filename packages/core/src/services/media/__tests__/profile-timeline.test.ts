import { Database } from "bun:sqlite";
import { createBunDatabase, migrateBunDatabase } from "@devpad/schema/database/bun";
import type { Database as MediaDatabase } from "@devpad/schema/database/types";
import {
	accounts,
	type DateGroup,
	type FilterItemType,
	type GitHubRepoCommit,
	type GitHubRepoPR,
	profileFilters,
	profileId,
	profiles,
	type RedditPost,
	type TimelineItem,
	userId,
} from "@devpad/schema/media";
import { type Backend, create_memory_backend, err } from "@f0rbit/corpus";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, test } from "bun:test";
import type { AppContext } from "../context";
import type { ProviderError, ProviderFactory } from "../platforms/types";
import { profile } from "../services/profiles";
import { store } from "../storage";
import { generateProfileTimeline, paginate_date_groups } from "../timeline/profile";

// ============================================================================
// Fixtures
// ============================================================================

const OWNER = "testuser";
const PUB = "pub";
const PRIV = "priv";
const PROFILE_ID = "prof_vis_1";
const USER_ID = "user_vis_1";
const GH = "acc_gh_1";
const RD = "acc_rd_1";

const sha = (c: string): string => c.repeat(40);

const commit = (s: string, author_date: string, message: string): GitHubRepoCommit => ({
	sha: s,
	message,
	author_name: "Test",
	author_email: "test@example.test",
	author_date,
	committer_name: "Test",
	committer_email: "test@example.test",
	committer_date: author_date,
	url: `https://github.test.invalid/commit/${s}`,
	branch: "main",
	additions: 10,
	deletions: 2,
	files_changed: 1,
});

const pr = (number: number, at: string, commit_shas: string[], title: string): GitHubRepoPR => ({
	id: number,
	number,
	title,
	body: null,
	state: "merged",
	url: `https://github.test.invalid/pull/${String(number)}`,
	created_at: at,
	updated_at: at,
	closed_at: at,
	merged_at: at,
	head_ref: "feature",
	base_ref: "main",
	commit_shas,
	merge_commit_sha: null,
	author_login: OWNER,
});

const PUB_COMMITS = [
	commit(sha("a"), "2026-03-05T10:00:00Z", "add widget"),
	commit(sha("b"), "2026-03-04T10:00:00Z", "fix keyword-alpha bug"),
	commit(sha("c"), "2026-03-03T10:00:00Z", "refactor"),
	commit(sha("d"), "2026-03-02T10:00:00Z", "pr work"),
	commit(sha("e"), "2026-03-01T10:00:00Z", "initial"),
];
const PUB_PRS = [pr(1, "2026-03-02T12:00:00Z", [sha("d")], "public feature")];
const PRIV_COMMITS = [commit(sha("f"), "2026-03-04T11:00:00Z", "private secret work")];
const PRIV_PRS = [pr(2, "2026-03-04T12:00:00Z", [sha("f")], "private secret pr")];

const REDDIT_POST: RedditPost = {
	id: "r1",
	name: "t3_r1",
	title: "reddit post",
	selftext: "hello",
	url: "https://reddit.test.invalid/r1",
	permalink: "/r/programming/r1",
	subreddit: "programming",
	subreddit_prefixed: "r/programming",
	author: OWNER,
	created_utc: Date.parse("2026-03-03T09:00:00Z") / 1000,
	score: 1,
	num_comments: 0,
	is_self: true,
	is_video: false,
	over_18: false,
	spoiler: false,
	stickied: false,
	locked: false,
	archived: false,
};

const must = <T>(result: { ok: true; value: T } | { ok: false; error: unknown }): T => {
	if (!result.ok) throw new Error(`fixture setup failed: ${JSON.stringify(result.error)}`);
	return result.value;
};

/** `meta_only_repos` appear in the meta store with no commit or PR store. */
const seed_corpus = async (backend: Backend, meta_only_repos: string[] = []): Promise<void> => {
	const now = "2026-03-06T00:00:00Z";
	const meta = must(store.github.meta(backend, GH));
	must(
		await meta.store.put({
			username: OWNER,
			repositories: [PUB, PRIV, ...meta_only_repos].map((name) => ({
				owner: OWNER,
				name,
				full_name: `${OWNER}/${name}`,
				default_branch: "main",
				branches: ["main"],
				is_private: name === PRIV,
				pushed_at: name === PUB ? "2026-03-05T10:00:00Z" : "2026-03-04T12:00:00Z",
				updated_at: now,
			})),
			total_repos_available: 2 + meta_only_repos.length,
			repos_fetched: 2 + meta_only_repos.length,
			fetched_at: now,
		}),
	);

	const repos: Array<[string, GitHubRepoCommit[], GitHubRepoPR[]]> = [
		[PUB, PUB_COMMITS, PUB_PRS],
		[PRIV, PRIV_COMMITS, PRIV_PRS],
	];
	for (const [name, commits, pull_requests] of repos) {
		const commit_store = must(store.github.commits(backend, GH, OWNER, name));
		must(
			await commit_store.store.put({
				owner: OWNER,
				repo: name,
				branches: ["main"],
				commits,
				total_commits: commits.length,
				fetched_at: now,
			}),
		);
		const pr_store = must(store.github.prs(backend, GH, OWNER, name));
		must(
			await pr_store.store.put({
				owner: OWNER,
				repo: name,
				pull_requests,
				total_prs: pull_requests.length,
				fetched_at: now,
			}),
		);
	}

	const posts = must(store.reddit.posts(backend, RD));
	must(await posts.store.put({ username: OWNER, posts: [REDDIT_POST], total_posts: 1, fetched_at: now }));
};

const create_db = async (): Promise<MediaDatabase> => {
	const sqlite = new Database(":memory:");
	migrateBunDatabase(sqlite);
	const db = createBunDatabase(sqlite);
	const now = new Date().toISOString();
	await db.insert(profiles).values([
		{ id: PROFILE_ID, user_id: USER_ID, slug: "public-timeline", name: "Public", created_at: now, updated_at: now },
		{ id: "prof_other", user_id: "user_other", slug: "other", name: "Other", created_at: now, updated_at: now },
	]);
	await db.insert(accounts).values(
		[
			{ id: GH, platform: "github" as const },
			{ id: RD, platform: "reddit" as const },
		].map(({ id, platform }) => ({
			id,
			profile_id: PROFILE_ID,
			platform,
			platform_user_id: `${platform}_user`,
			platform_username: OWNER,
			access_token_encrypted: "unused",
			is_active: true,
			created_at: now,
			updated_at: now,
		})),
	);
	return db;
};

/** Memory backend that records every store whose latest snapshot is read. */
const counting_backend = (): { backend: Backend; reads: string[] } => {
	const inner = create_memory_backend();
	const reads: string[] = [];
	const backend: Backend = {
		...inner,
		metadata: {
			...inner.metadata,
			get_latest: (store_id) => {
				reads.push(store_id);
				return inner.metadata.get_latest(store_id);
			},
		},
	};
	return { backend, reads };
};

type Rule = {
	account_id?: string;
	filter_type: "include" | "exclude";
	filter_key: "repo" | "keyword" | "subreddit";
	filter_value: string;
	item_type?: FilterItemType | null;
};

const add_rules = async (db: MediaDatabase, rules: Rule[]): Promise<void> => {
	const now = new Date().toISOString();
	for (const [index, r] of rules.entries()) {
		await db.insert(profileFilters).values({
			id: `filter_${String(index)}_${String(Math.random()).slice(2)}`,
			profile_id: PROFILE_ID,
			account_id: r.account_id ?? GH,
			filter_type: r.filter_type,
			filter_key: r.filter_key,
			filter_value: r.filter_value,
			item_type: r.item_type ?? null,
			created_at: now,
			updated_at: now,
		});
	}
};

const include_repo = (repo: string, item_type: FilterItemType | null = null): Rule => ({
	filter_type: "include",
	filter_key: "repo",
	filter_value: `${OWNER}/${repo}`,
	item_type,
});

const flatten = (groups: DateGroup[]): TimelineItem[] =>
	groups.flatMap((group) => group.items.flatMap((entry) => (entry.type === "commit_group" ? entry.commits : [entry])));

const commit_shas = (items: TimelineItem[]): string[] =>
	items.flatMap((item) => (item.payload.type === "commit" ? [item.payload.sha] : [])).toSorted();

const pr_numbers = (items: TimelineItem[]): number[] =>
	items.flatMap((item) => (item.payload.type === "pull_request" ? [item.payload.number] : []));

const post_group = (date: string, n: number): DateGroup => ({
	date,
	items: Array.from({ length: n }, (_, i) => ({
		id: `${date}-${String(i)}`,
		platform: "reddit" as const,
		type: "post" as const,
		timestamp: `${date}T00:00:00Z`,
		title: "t",
		url: "https://reddit.test.invalid/x",
		payload: {
			type: "post" as const,
			content: "c",
			author_handle: "a",
			reply_count: 0,
			repost_count: 0,
			like_count: 0,
			has_media: false,
			is_reply: false,
			is_repost: false,
		},
	})),
});

let db: MediaDatabase;
let backend: Backend;
let reads: string[];

const timeline = async (options: { limit?: number; before?: string; since?: string } = {}) => {
	const result = await generateProfileTimeline({ db, backend, profileId: PROFILE_ID, ...options });
	return must(result);
};

beforeEach(async () => {
	db = await create_db();
	({ backend, reads } = counting_backend());
	await seed_corpus(backend);
	reads.length = 0;
});

// ============================================================================
// Profile timeline
// ============================================================================

describe("profile timeline — GitHub default hidden", () => {
	test("no rules: no GitHub item renders (public or private); reddit is unaffected", async () => {
		const result = await timeline();
		const items = flatten(result.data.groups);
		expect(items.filter((i) => i.platform === "github")).toEqual([]);
		expect(items.map((i) => i.id)).toEqual(["reddit:post:r1"]);
		expect(JSON.stringify(result)).not.toContain("secret");
	});

	test("hidden repos' commit/PR stores are never read", async () => {
		await timeline();
		expect(reads.filter((id) => id.includes("/commits/") || id.includes("/prs/"))).toEqual([]);

		reads.length = 0;
		await add_rules(db, [include_repo(PUB, "commit")]);
		await timeline();
		const repo_reads = reads.filter((id) => id.includes("/commits/") || id.includes("/prs/"));
		expect(repo_reads.length).toBeGreaterThan(0);
		expect(repo_reads.every((id) => id.endsWith(`/${OWNER}/${PUB}`))).toBe(true);
	});

	test("commits-only include: public commits (PR commit included), no PRs, nothing private", async () => {
		await add_rules(db, [include_repo(PUB, "commit")]);
		const result = await timeline();
		const items = flatten(result.data.groups).filter((i) => i.platform === "github");
		expect(commit_shas(items)).toEqual(PUB_COMMITS.map((c) => c.sha).toSorted());
		expect(pr_numbers(items)).toEqual([]);
		expect(JSON.stringify(result)).not.toContain("secret");

		const groups = result.data.groups.flatMap((g) => g.items).filter((e) => e.type === "commit_group");
		for (const group of groups) {
			expect(group.total_additions).toBe(group.commits.length * 10);
			expect(group.total_deletions).toBe(group.commits.length * 2);
		}
	});

	test("PRs-only include: the PR keeps its own commits; no standalone commit stream", async () => {
		await add_rules(db, [include_repo(PUB, "pull_request")]);
		const result = await timeline();
		const items = flatten(result.data.groups).filter((i) => i.platform === "github");
		expect(pr_numbers(items)).toEqual([1]);
		expect(commit_shas(items)).toEqual([]);
		expect(result.data.groups.flatMap((g) => g.items).some((e) => e.type === "commit_group")).toBe(false);

		const pr_item = items.find((i) => i.payload.type === "pull_request");
		const pr_commits = pr_item?.payload.type === "pull_request" ? pr_item.payload.commits : [];
		expect(pr_commits).toEqual([
			{ sha: sha("d"), message: "pr work", url: `https://github.test.invalid/commit/${sha("d")}` },
		]);
		expect(JSON.stringify(result)).not.toContain("add widget");
	});

	test("commits + PRs: a PR's commits appear inside the PR, not twice", async () => {
		await add_rules(db, [include_repo(PUB)]);
		const items = flatten((await timeline()).data.groups).filter((i) => i.platform === "github");
		expect(commit_shas(items)).not.toContain(sha("d"));
		const pr_item = items.find((i) => i.payload.type === "pull_request");
		expect(pr_item?.payload.type === "pull_request" ? pr_item.payload.commits.map((c) => c.sha) : []).toEqual([
			sha("d"),
		]);
	});

	test("private repo renders only once included; GitHub's private flag is not consulted", async () => {
		await add_rules(db, [include_repo(PRIV)]);
		const items = flatten((await timeline()).data.groups).filter((i) => i.platform === "github");
		expect(commit_shas(items)).toEqual([]);
		expect(pr_numbers(items)).toEqual([2]);
		const pr_item = items.find((i) => i.payload.type === "pull_request");
		expect(pr_item?.payload.type === "pull_request" ? pr_item.payload.commits.map((c) => c.sha) : []).toEqual([
			sha("f"),
		]);
	});

	test("legacy exclude wins over include", async () => {
		await add_rules(db, [
			include_repo(PUB),
			{ filter_type: "exclude", filter_key: "repo", filter_value: `${OWNER}/${PUB}`, item_type: "commit" },
		]);
		const items = flatten((await timeline()).data.groups).filter((i) => i.platform === "github");
		expect(pr_numbers(items)).toEqual([1]);
		expect(commit_shas(items)).toEqual([]);
	});

	test("repo match is case-insensitive", async () => {
		await add_rules(db, [{ ...include_repo(PUB), filter_value: "TestUser/PUB" }]);
		const items = flatten((await timeline()).data.groups).filter((i) => i.platform === "github");
		expect(commit_shas(items).length).toBe(PUB_COMMITS.length - 1);
	});
});

describe("profile timeline — keyword filters over visible repos", () => {
	test("keyword include on the GitHub account narrows GitHub only; repo includes don't widen it", async () => {
		await add_rules(db, [include_repo(PUB), { filter_type: "include", filter_key: "keyword", filter_value: "alpha" }]);
		const items = flatten((await timeline()).data.groups);
		expect(commit_shas(items.filter((i) => i.platform === "github"))).toEqual([sha("b")]);
		expect(items.some((i) => i.platform === "reddit")).toBe(true);
	});

	test("keyword exclude removes matching commits and recomputes group totals", async () => {
		await add_rules(db, [
			include_repo(PUB, "commit"),
			{ filter_type: "exclude", filter_key: "keyword", filter_value: "alpha" },
		]);
		const result = await timeline();
		const github = flatten(result.data.groups).filter((i) => i.platform === "github");
		expect(commit_shas(github)).not.toContain(sha("b"));
		expect(commit_shas(github).length).toBe(PUB_COMMITS.length - 1);
	});

	test("keyword include cannot reveal a hidden repo", async () => {
		await add_rules(db, [{ filter_type: "include", filter_key: "keyword", filter_value: "secret" }]);
		const result = await timeline();
		expect(flatten(result.data.groups).filter((i) => i.platform === "github")).toEqual([]);
	});

	test("filters on the reddit account leave GitHub visibility alone", async () => {
		await add_rules(db, [
			include_repo(PUB, "pull_request"),
			{ account_id: RD, filter_type: "exclude", filter_key: "subreddit", filter_value: "programming" },
		]);
		const items = flatten((await timeline()).data.groups);
		expect(items.some((i) => i.platform === "reddit")).toBe(false);
		expect(pr_numbers(items)).toEqual([1]);
	});
});

describe("profile timeline — pagination", () => {
	test("next_before walks every date exactly once and stops", async () => {
		await add_rules(db, [include_repo(PUB), include_repo(PRIV)]);
		const full = await timeline();
		expect(full.meta.has_more).toBe(false);
		expect(full.meta.next_before).toBeNull();
		const all_dates = full.data.groups.map((g) => g.date);

		const seen: string[] = [];
		let before: string | undefined;
		for (let page = 0; page < 20; page++) {
			const result = await timeline({ limit: 1, before });
			seen.push(...result.data.groups.map((g) => g.date));
			if (!result.meta.has_more) {
				expect(result.meta.next_before).toBeNull();
				break;
			}
			before = result.meta.next_before ?? undefined;
		}
		expect(seen).toEqual(all_dates);
	});

	test("since is inclusive, before is exclusive", async () => {
		await add_rules(db, [include_repo(PUB)]);
		const result = await timeline({ since: "2026-03-02", before: "2026-03-05" });
		expect(result.data.groups.map((g) => g.date)).toEqual(["2026-03-04", "2026-03-03", "2026-03-02"]);
	});

	test("paginate_date_groups never splits a group", () => {
		const groups = [post_group("2026-01-03", 3), post_group("2026-01-02", 1), post_group("2026-01-01", 1)];
		const page = paginate_date_groups(groups, { limit: 2 });
		expect(page.groups.map((g) => g.items.length)).toEqual([3]);
		expect(page).toMatchObject({ has_more: true, next_before: "2026-01-03" });
		expect(paginate_date_groups(groups, { limit: 4, since: "2026-01-02" })).toMatchObject({
			has_more: false,
			next_before: null,
		});
	});
});

// ============================================================================
// Visibility listing + set_repo
// ============================================================================

const ctx = (): AppContext => {
	const providerFactory: ProviderFactory = {
		create: async () => err<ProviderError>({ kind: "network_error", cause: new Error("unused") }),
	};
	return { db, backend, providerFactory, encryptionKey: "unused" };
};

const owner = userId(USER_ID);
const prof = profileId(PROFILE_ID);

const include_rows = async () =>
	(await db.select().from(profileFilters).where(eq(profileFilters.profile_id, PROFILE_ID))).filter(
		(r) => r.filter_key === "repo" && r.filter_type === "include",
	);

describe("profile visibility service", () => {
	test("listing: every repo with totals, nothing visible by default", async () => {
		const listing = must(await profile.visibility.get(ctx(), owner, prof));
		expect(listing.repos).toEqual([
			{
				full_name: `${OWNER}/${PUB}`,
				is_private: false,
				pushed_at: "2026-03-05T10:00:00Z",
				visible: false,
				commits: { total: PUB_COMMITS.length, visible: 0, enabled: false },
				pull_requests: { total: PUB_PRS.length, visible: 0, enabled: false },
			},
			{
				full_name: `${OWNER}/${PRIV}`,
				is_private: true,
				pushed_at: "2026-03-04T12:00:00Z",
				visible: false,
				commits: { total: PRIV_COMMITS.length, visible: 0, enabled: false },
				pull_requests: { total: PRIV_PRS.length, visible: 0, enabled: false },
			},
		]);
	});

	test("set_repo replaces include rows and the listing + timeline agree", async () => {
		const svc = ctx();
		const repo = `${OWNER}/${PUB}`;

		must(
			await profile.visibility.set_repo(svc, owner, prof, { repo, visible: true, commits: true, pull_requests: false }),
		);
		expect((await include_rows()).map((r) => r.item_type)).toEqual(["commit"]);
		let entry = must(await profile.visibility.get(svc, owner, prof)).repos[0];
		expect(entry).toMatchObject({
			visible: true,
			commits: { visible: 5, enabled: true },
			pull_requests: { visible: 0, enabled: false },
		});
		expect(pr_numbers(flatten((await timeline()).data.groups))).toEqual([]);

		must(
			await profile.visibility.set_repo(svc, owner, prof, { repo, visible: true, commits: true, pull_requests: true }),
		);
		expect((await include_rows()).map((r) => r.item_type)).toEqual([null]);
		entry = must(await profile.visibility.get(svc, owner, prof)).repos[0];
		expect(entry).toMatchObject({
			visible: true,
			commits: { visible: 5, enabled: true },
			pull_requests: { visible: 1, enabled: true },
		});

		must(
			await profile.visibility.set_repo(svc, owner, prof, {
				repo: "TESTUSER/PUB",
				visible: false,
				commits: false,
				pull_requests: false,
			}),
		);
		expect(await include_rows()).toEqual([]);
		expect(flatten((await timeline()).data.groups).filter((i) => i.platform === "github")).toEqual([]);
	});

	test("enabled reflects the stored rules even when the repo has no items of that type", async () => {
		// A repo whose PR store was never written: total 0, but the PR toggle is still on.
		backend = create_memory_backend();
		await seed_corpus(backend, ["empty"]);
		must(
			await profile.visibility.set_repo(ctx(), owner, prof, {
				repo: `${OWNER}/empty`,
				visible: true,
				commits: false,
				pull_requests: true,
			}),
		);
		const entry = must(await profile.visibility.get(ctx(), owner, prof)).repos.find(
			(r) => r.full_name === `${OWNER}/empty`,
		);
		expect(entry).toMatchObject({
			visible: true,
			commits: { total: 0, visible: 0, enabled: false },
			pull_requests: { total: 0, visible: 0, enabled: true },
		});
	});

	test("set_repo leaves legacy exclude rows alone (hide still wins)", async () => {
		await add_rules(db, [{ filter_type: "exclude", filter_key: "repo", filter_value: `${OWNER}/${PRIV}` }]);
		must(
			await profile.visibility.set_repo(ctx(), owner, prof, {
				repo: `${OWNER}/${PRIV}`,
				visible: true,
				commits: true,
				pull_requests: true,
			}),
		);
		const listing = must(await profile.visibility.get(ctx(), owner, prof));
		expect(listing.repos.find((r) => r.is_private)).toMatchObject({
			visible: false,
			commits: { enabled: false },
			pull_requests: { enabled: false },
		});
	});

	test("ownership: another user gets forbidden; unknown profile not_found", async () => {
		const other = userId("user_other");
		const got = await profile.visibility.get(ctx(), other, prof);
		expect(got.ok ? null : got.error.kind).toBe("forbidden");
		const set = await profile.visibility.set_repo(ctx(), other, prof, {
			repo: `${OWNER}/${PUB}`,
			visible: true,
			commits: true,
			pull_requests: true,
		});
		expect(set.ok ? null : set.error.kind).toBe("forbidden");
		expect(await include_rows()).toEqual([]);

		const missing = await profile.visibility.get(ctx(), owner, profileId("prof_missing"));
		expect(missing.ok ? null : missing.error.kind).toBe("not_found");
	});

	test("set_repo on a profile with no GitHub account is not_found", async () => {
		const set = await profile.visibility.set_repo(ctx(), userId("user_other"), profileId("prof_other"), {
			repo: `${OWNER}/${PUB}`,
			visible: true,
			commits: true,
			pull_requests: true,
		});
		expect(set.ok ? null : set.error.kind).toBe("not_found");
	});
});
