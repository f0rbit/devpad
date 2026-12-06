import { Database } from "bun:sqlite";
import { createBunDatabase, migrateBunDatabase } from "@devpad/schema/database/bun";
import type { Database as MediaDatabase } from "@devpad/schema/database/types";
import { type GitHubSyncState, type Platform, accounts, profiles, rateLimits } from "@devpad/schema/media";
import { type Backend, type CorpusError, err, ok } from "@f0rbit/corpus";
import { eq } from "drizzle-orm";
import type { AppContext, GitHubProviderLike } from "../context";
import { type GitHubProviderConfig, GitHubProvider } from "../platforms/github";
import type { ProviderError, ProviderFactory } from "../platforms/types";
import { store } from "../storage";
import { secrets } from "../utils";

// ============================================================================
// In-memory GitHub REST fake (Provider pattern — counts every HTTP call)
// ============================================================================

export type FakeCommit = {
	sha: string;
	message: string;
	author_name: string;
	author_email: string;
	author_date: string;
	committer_date: string;
};

export type FakePR = {
	id: number;
	number: number;
	title: string;
	state: "open" | "closed";
	created_at: string;
	updated_at: string;
	closed_at: string | null;
	merged_at: string | null;
	merge_commit_sha: string | null;
	head_ref: string;
	base_ref: string;
	user_login: string;
};

export type FakeRepo = {
	owner: string;
	name: string;
	is_private: boolean;
	fork: boolean;
	pushed_at: string | null;
	updated_at: string;
	default_branch: string;
	branches: string[];
	commits: FakeCommit[];
	pulls: FakePR[];
	pr_commits: Record<string, string[]>;
};

export type FakeCall = { path: string; params: Record<string, string> };

export type FakeGitHubOptions = {
	username: string;
	repos: FakeRepo[];
	rate_limit: { limit: number; start_remaining: number; reset_at: number; cost_per_call?: number };
	fail_on?: (call: FakeCall) => boolean;
	provider_config?: Partial<GitHubProviderConfig>;
};

export const createFakeGitHub = (options: FakeGitHubOptions) => {
	const calls: FakeCall[] = [];
	let remaining = options.rate_limit.start_remaining;
	const cost = options.rate_limit.cost_per_call ?? 1;
	let failing = false;

	const respond = (data: unknown, status = 200, remaining_override?: number): Response => {
		const headers = new Headers({
			"content-type": "application/json",
			"x-ratelimit-limit": String(options.rate_limit.limit),
			"x-ratelimit-remaining": String(remaining_override ?? Math.max(0, remaining)),
			"x-ratelimit-reset": String(options.rate_limit.reset_at),
		});
		return new Response(JSON.stringify(data), { status, headers });
	};

	const fetchImpl = (async (input: string | URL | Request): Promise<Response> => {
		const url = new URL(typeof input === "string" ? input : input instanceof Request ? input.url : String(input));
		const path = url.pathname;
		const params = Object.fromEntries(url.searchParams);
		calls.push({ path, params });
		remaining -= cost;

		const fail = failing || (options.fail_on?.({ path, params }) ?? false);
		if (fail) return respond({ message: "API rate limit exceeded" }, 403, 0);

		const page = Number.parseInt(params.page ?? "1", 10);
		const per_page = Number.parseInt(params.per_page ?? "30", 10);

		if (path === "/user") return respond({ login: options.username });

		if (path === "/user/repos") {
			const sorted = options.repos.toSorted(
				(a, b) => new Date(b.pushed_at ?? 0).getTime() - new Date(a.pushed_at ?? 0).getTime(),
			);
			const slice = sorted.slice((page - 1) * per_page, page * per_page);
			return respond(
				slice.map((repo, index) => ({
					id: options.repos.indexOf(repo) + 1 + index * 1000,
					name: repo.name,
					full_name: `${repo.owner}/${repo.name}`,
					owner: { login: repo.owner },
					default_branch: repo.default_branch,
					private: repo.is_private,
					fork: repo.fork,
					pushed_at: repo.pushed_at,
					updated_at: repo.updated_at,
				})),
			);
		}

		const repo_match = path.match(/^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/);
		if (repo_match) {
			const owner = repo_match[1];
			const name = repo_match[2];
			const sub = repo_match[3];
			const repo = options.repos.find((r) => r.owner === owner && r.name === name);
			if (!repo) return respond({ message: "Not Found" }, 404);
			const full_name = `${owner}/${name}`;

			if (sub === "/branches") return respond(repo.branches.map((branch_name) => ({ name: branch_name })));

			if (sub === "/commits") {
				const since = params.since;
				const matching = since ? repo.commits.filter((c) => c.committer_date >= since) : repo.commits;
				const slice = matching.slice((page - 1) * per_page, page * per_page);
				return respond(
					slice.map((c) => ({
						sha: c.sha,
						commit: {
							message: c.message,
							author: { name: c.author_name, email: c.author_email, date: c.author_date },
							committer: { name: c.author_name, email: c.author_email, date: c.committer_date },
						},
						html_url: `https://github.com/${full_name}/commit/${c.sha}`,
					})),
				);
			}

			if (sub === "/pulls") {
				const sorted = repo.pulls.toSorted(
					(a, b) => new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime(),
				);
				const slice = sorted.slice((page - 1) * per_page, page * per_page);
				return respond(
					slice.map((p) => ({
						id: p.id,
						number: p.number,
						title: p.title,
						body: null,
						state: p.state,
						html_url: `https://github.com/${full_name}/pull/${String(p.number)}`,
						created_at: p.created_at,
						updated_at: p.updated_at,
						closed_at: p.closed_at,
						merged_at: p.merged_at,
						head: { ref: p.head_ref },
						base: { ref: p.base_ref },
						merge_commit_sha: p.merge_commit_sha,
						user: { login: p.user_login, avatar_url: `https://avatars.githubusercontent.com/u/${String(p.id)}` },
					})),
				);
			}

			const pr_match = sub?.match(/^\/pulls\/(\d+)\/commits$/);
			if (pr_match) {
				return respond((repo.pr_commits[String(pr_match[1])] ?? []).map((sha) => ({ sha })));
			}
		}

		return respond({ message: "Not Found" }, 404);
	}) as typeof fetch;

	const provider = new GitHubProvider(options.provider_config ?? {}, fetchImpl);

	return {
		calls,
		provider,
		startFailing: () => {
			failing = true;
		},
	};
};

export const make_commit = (
	sha: string,
	committer_date: string,
	message = `commit ${sha.slice(0, 6)}`,
): FakeCommit => ({
	sha,
	message,
	author_name: "Test User",
	author_email: "test@example.com",
	author_date: committer_date,
	committer_date,
});

export const make_pr = (
	number: number,
	updated_at: string,
	state: "open" | "closed" = "open",
	merged_at: string | null = null,
): FakePR => ({
	id: 900000 + number,
	number,
	title: `PR ${String(number)}`,
	state,
	created_at: "2025-01-01T00:00:00Z",
	updated_at,
	closed_at: state === "closed" ? updated_at : null,
	merged_at,
	merge_commit_sha: merged_at ? `merge${String(number)}` : null,
	head_ref: "feature",
	base_ref: "main",
	user_login: "testuser",
});

export const repoA = (): FakeRepo => ({
	owner: "testuser",
	name: "repo-a",
	is_private: false,
	fork: false,
	pushed_at: "2026-01-01T00:00:00Z",
	updated_at: "2026-01-01T00:00:00Z",
	default_branch: "main",
	branches: ["main"],
	commits: [
		make_commit("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "2025-12-01T00:00:00Z"),
		make_commit("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "2025-12-15T00:00:00Z"),
	],
	pulls: [make_pr(1, "2025-12-20T00:00:00Z"), make_pr(2, "2025-12-10T00:00:00Z")],
	pr_commits: {
		"1": ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"],
		"2": ["bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"],
	},
});

export const repoB = (): FakeRepo => ({
	owner: "testuser",
	name: "repo-b",
	is_private: false,
	fork: false,
	pushed_at: "2025-06-01T00:00:00Z",
	updated_at: "2025-06-01T00:00:00Z",
	default_branch: "main",
	branches: ["main"],
	commits: [make_commit("cccccccccccccccccccccccccccccccccccccccc", "2025-05-01T00:00:00Z")],
	pulls: [],
	pr_commits: {},
});

export const reset_at_epoch = (): number => Math.floor(Date.now() / 1000) + 3600;

// ============================================================================
// Test DB + AppContext helper
// ============================================================================

export const TEST_KEY = "test-encryption-key";

export const createTestDb = (): MediaDatabase => {
	const sqlite = new Database(":memory:");
	migrateBunDatabase(sqlite);
	return createBunDatabase(sqlite);
};

export const providerFactory: ProviderFactory = {
	create: async () => err<ProviderError>({ kind: "network_error", cause: new Error("unused") }),
};

export const makeCtx = (
	db: MediaDatabase,
	backend: Backend,
	provider: GitHubProviderLike,
	factory: ProviderFactory = providerFactory,
): AppContext => ({
	db,
	backend,
	providerFactory: factory,
	encryptionKey: TEST_KEY,
	gitHubProvider: provider,
});

export const seedProfile = async (db: MediaDatabase, profile_id: string, user_id: string): Promise<void> => {
	const now = new Date().toISOString();
	await db.insert(profiles).values({
		id: profile_id,
		user_id,
		slug: profile_id,
		name: profile_id,
		created_at: now,
		updated_at: now,
	});
};

export type SeedAccountInput = {
	id: string;
	profile_id: string;
	platform: Platform;
	last_fetched_at?: string | null;
};

export const seedPlatformAccount = async (db: MediaDatabase, input: SeedAccountInput): Promise<void> => {
	const now = new Date().toISOString();
	const encrypted = await secrets.encrypt("test-token", TEST_KEY);
	if (!encrypted.ok) throw new Error("test token encryption failed");
	await db.insert(accounts).values({
		id: input.id,
		profile_id: input.profile_id,
		platform: input.platform,
		platform_user_id: `${input.platform}_${input.id}`,
		platform_username: input.platform === "github" ? "testuser" : input.id,
		access_token_encrypted: encrypted.value,
		is_active: true,
		last_fetched_at: input.last_fetched_at ?? null,
		created_at: now,
		updated_at: now,
	});
};

export const seedAccount = async (
	db: MediaDatabase,
	account_id: string,
	last_fetched_at: string | null = null,
): Promise<void> => {
	await seedProfile(db, "prof_test_1", "user_test_1");
	await seedPlatformAccount(db, { id: account_id, profile_id: "prof_test_1", platform: "github", last_fetched_at });
};

export const loadAccount = async (db: MediaDatabase, account_id: string, user_id = "user_test_1") => {
	const row = await db.select().from(accounts).where(eq(accounts.id, account_id)).get();
	if (!row) throw new Error("test account not seeded");
	return { ...row, user_id };
};

export const getRateLimitRow = async (db: MediaDatabase, account_id: string) =>
	db.select().from(rateLimits).where(eq(rateLimits.account_id, account_id)).get();

export const storedCommits = async (backend: Backend, account_id: string, owner: string, repo: string) => {
	const result = store.github.commits(backend, account_id, owner, repo);
	if (!result.ok) return null;
	const latest = await result.value.store.get_latest();
	return latest.ok ? latest.value.data : null;
};

export const storedPRs = async (backend: Backend, account_id: string, owner: string, repo: string) => {
	const result = store.github.prs(backend, account_id, owner, repo);
	if (!result.ok) return null;
	const latest = await result.value.store.get_latest();
	return latest.ok ? latest.value.data : null;
};

export const latestSyncState = async (backend: Backend, account_id: string): Promise<GitHubSyncState | null> => {
	const result = store.github.meta(backend, account_id);
	if (!result.ok) return null;
	const latest = await result.value.store.get_latest();
	return latest.ok ? (latest.value.data.sync_state ?? null) : null;
};

export const callsTo = (calls: FakeCall[], substring: string): FakeCall[] =>
	calls.filter((c) => c.path.includes(substring));

// ============================================================================
// Failing backend (wraps the in-memory backend; fails chosen metadata ops)
// ============================================================================

export type BackendFailures = {
	get_latest?: (store_id: string) => boolean;
	put?: (store_id: string) => boolean;
};

const storage_error = (operation: string): CorpusError => ({
	kind: "storage_error",
	cause: new Error(`injected ${operation} failure`),
	operation,
});

export const failingBackend = (inner: Backend, failures: BackendFailures): Backend => ({
	...inner,
	metadata: {
		...inner.metadata,
		get_latest: (store_id) =>
			failures.get_latest?.(store_id)
				? Promise.resolve(err(storage_error("get_latest")))
				: inner.metadata.get_latest(store_id),
		put: (meta) =>
			failures.put?.(meta.store_id) ? Promise.resolve(err(storage_error("put"))) : inner.metadata.put(meta),
	},
});

// ============================================================================
// Second platform (devpad raw store) + timeline readers
// ============================================================================

export const devpadRaw = (task_id: string): Record<string, unknown> => ({
	fetched_at: new Date().toISOString(),
	tasks: [
		{
			id: task_id,
			title: `Task ${task_id}`,
			status: "done",
			tags: [],
			created_at: "2025-12-02T00:00:00Z",
			updated_at: "2025-12-02T00:00:00Z",
		},
	],
});

/** Devpad accounts sync from `devpadRaw`; accounts whose platform_user_id is in `failing` error. */
export const devpadFactory = (failing: ReadonlySet<string> = new Set()): ProviderFactory => ({
	create: async (_platform, platform_user_id) =>
		platform_user_id !== null && failing.has(platform_user_id)
			? err<ProviderError>({ kind: "network_error", cause: new Error("injected provider failure") })
			: ok(devpadRaw(platform_user_id ?? "unknown")),
});

export const latestTimeline = async (backend: Backend, user_id: string) => {
	const result = store.timeline(backend, user_id);
	if (!result.ok) return null;
	const latest = await result.value.store.get_latest();
	return latest.ok ? latest.value : null;
};

export const timelinePlatforms = async (backend: Backend, user_id: string): Promise<string[]> => {
	const timeline = await latestTimeline(backend, user_id);
	if (!timeline) return [];
	const platforms = timeline.data.groups.flatMap((group) =>
		group.items.flatMap((item) =>
			item.type === "commit_group" ? item.commits.map((c) => c.platform) : [item.platform],
		),
	);
	return [...new Set(platforms)].toSorted();
};

export const latestMetaVersion = async (backend: Backend, account_id: string): Promise<string | null> => {
	const result = store.github.meta(backend, account_id);
	if (!result.ok) return null;
	const latest = await result.value.store.get_latest();
	return latest.ok ? latest.value.meta.version : null;
};
