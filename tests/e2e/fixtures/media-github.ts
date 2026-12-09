/**
 * Fake GitHub REST API for media sync, shared by the integration suite (both
 * targets) and the render crawl. Media corpus stores can only be written by a
 * real sync (`POST /connections/:id/refresh` → `GitHubProvider`), so tests
 * register a fixture account under an access token and the servers route
 * `https://api.github.com` to `github_rest_fake.handle`:
 *
 * - bun target: `createBunApp({ github_fetch })` injects it as the provider's octokit fetch;
 * - workerd targets: the harness `outbound` handler forwards GitHub calls here.
 *
 * Accounts are keyed by the request's token, so concurrent suites never see
 * each other's repos. Unregistered tokens get `null` (the caller decides).
 * Response shapes mirror `packages/core/src/services/media/__tests__/github-fake.ts`.
 * Node-safe: no runtime imports.
 */

export type FakeGitHubCommit = { sha: string; message: string; date: string };

export type FakeGitHubPR = {
	number: number;
	title: string;
	state: "open" | "closed";
	updated_at: string;
	merged_at: string | null;
	commit_shas: readonly string[];
};

export type FakeGitHubRepo = {
	owner: string;
	name: string;
	is_private: boolean;
	pushed_at: string;
	commits: readonly FakeGitHubCommit[];
	pulls: readonly FakeGitHubPR[];
};

export type FakeGitHubAccount = { username: string; repos: readonly FakeGitHubRepo[] };

export const GITHUB_API_ORIGIN = "https://api.github.com";

const RATE_LIMIT = 5000;

const respond = (data: unknown, status = 200): Response =>
	new Response(JSON.stringify(data), {
		status,
		headers: {
			"content-type": "application/json",
			"x-ratelimit-limit": String(RATE_LIMIT),
			"x-ratelimit-remaining": String(RATE_LIMIT - 1),
			"x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 3600),
		},
	});

const token_of = (request: Request): string | null => {
	const header = request.headers.get("authorization");
	if (header === null) return null;
	const match = /^(?:token|bearer)\s+(.+)$/i.exec(header.trim());
	return match?.[1] ?? null;
};

const page_of = <T>(items: readonly T[], params: URLSearchParams): T[] => {
	const page = Number.parseInt(params.get("page") ?? "1", 10);
	const per_page = Number.parseInt(params.get("per_page") ?? "30", 10);
	return items.slice((page - 1) * per_page, page * per_page);
};

/** Non-mutating sort (the test tsconfigs target ES2022, so no `toSorted`). */
const sorted_by = <T>(items: readonly T[], key: (item: T) => string): T[] => {
	const copy = [...items];
	copy.sort((a, b) => key(b).localeCompare(key(a)));
	return copy;
};

const repo_body = (repo: FakeGitHubRepo, index: number) => ({
	id: 100_000 + index,
	name: repo.name,
	full_name: `${repo.owner}/${repo.name}`,
	owner: { login: repo.owner },
	default_branch: "main",
	private: repo.is_private,
	fork: false,
	pushed_at: repo.pushed_at,
	updated_at: repo.pushed_at,
});

const commit_body = (repo: FakeGitHubRepo, commit: FakeGitHubCommit, username: string) => ({
	sha: commit.sha,
	commit: {
		message: commit.message,
		author: { name: username, email: `${username}@example.test`, date: commit.date },
		committer: { name: username, email: `${username}@example.test`, date: commit.date },
	},
	html_url: `https://github.com/${repo.owner}/${repo.name}/commit/${commit.sha}`,
});

const pr_body = (repo: FakeGitHubRepo, pr: FakeGitHubPR, username: string) => ({
	id: 900_000 + pr.number,
	number: pr.number,
	title: pr.title,
	body: null,
	state: pr.state,
	html_url: `https://github.com/${repo.owner}/${repo.name}/pull/${String(pr.number)}`,
	created_at: pr.updated_at,
	updated_at: pr.updated_at,
	closed_at: pr.state === "closed" ? pr.updated_at : null,
	merged_at: pr.merged_at,
	head: { ref: `feature-${String(pr.number)}` },
	base: { ref: "main" },
	merge_commit_sha: null,
	user: { login: username, avatar_url: `https://avatars.githubusercontent.com/u/${String(pr.number)}` },
});

const repo_route = (account: FakeGitHubAccount, path: string, params: URLSearchParams): Response => {
	const match = /^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/.exec(path);
	const repo = match ? account.repos.find((r) => r.owner === match[1] && r.name === match[2]) : undefined;
	if (match === null || repo === undefined) return respond({ message: "Not Found" }, 404);
	const sub = match[3] ?? "";
	if (sub === "/branches") return respond([{ name: "main" }]);
	if (sub === "/commits") {
		const since = params.get("since");
		const matching = repo.commits.filter((c) => since === null || c.date >= since);
		return respond(page_of(matching, params).map((c) => commit_body(repo, c, account.username)));
	}
	if (sub === "/pulls") {
		const newest_first = sorted_by(repo.pulls, (pr) => pr.updated_at);
		return respond(page_of(newest_first, params).map((p) => pr_body(repo, p, account.username)));
	}
	const pr_commits = /^\/pulls\/(\d+)\/commits$/.exec(sub);
	if (pr_commits !== null) {
		const pr = repo.pulls.find((p) => String(p.number) === pr_commits[1]);
		return respond((pr?.commit_shas ?? []).map((sha) => ({ sha })));
	}
	return respond({ message: "Not Found" }, 404);
};

export const create_github_rest_fake = () => {
	const accounts = new Map<string, FakeGitHubAccount>();

	/** A response when the request targets the GitHub API with a registered token, else `null`. */
	const handle = (request: Request): Response | null => {
		const url = new URL(request.url);
		if (url.origin !== GITHUB_API_ORIGIN) return null;
		const token = token_of(request);
		const account = token === null ? undefined : accounts.get(token);
		if (account === undefined) return null;
		if (url.pathname === "/user") return respond({ login: account.username, id: 4242 });
		if (url.pathname === "/user/repos") {
			const newest_first = sorted_by(account.repos, (repo) => repo.pushed_at);
			return respond(
				page_of(newest_first, url.searchParams).map((repo) => repo_body(repo, account.repos.indexOf(repo))),
			);
		}
		return repo_route(account, url.pathname, url.searchParams);
	};

	return {
		register: (token: string, account: FakeGitHubAccount): void => {
			accounts.set(token, account);
		},
		unregister: (token: string): void => {
			accounts.delete(token);
		},
		handle,
		/** `typeof fetch` adapter for `GitHubProvider`'s octokit; unregistered GitHub calls answer 401. */
		fetch: (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
			const request = new Request(input, init);
			return Promise.resolve(handle(request) ?? respond({ message: "Bad credentials" }, 401));
		},
	};
};

/** The process-wide fake both integration targets route GitHub calls to. */
export const github_rest_fake = create_github_rest_fake();

const commit = (sha_char: string, date: string, message: string): FakeGitHubCommit => ({
	sha: sha_char.repeat(40),
	message,
	date,
});

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

/**
 * Dates are relative to seed time (like the pipelines fixture), so the dashboard's year heatmap
 * and the timeline always open on populated days. Day 0 is yesterday (UTC); the newest event
 * lands at noon on it, every other event a whole number of days earlier.
 */
const now = new Date();
const ANCHOR_MS = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - DAY_MS;
const at = (day: number, hour: number): string => new Date(ANCHOR_MS + day * DAY_MS + hour * HOUR_MS).toISOString();

const HISTORY_END_MS = ANCHOR_MS - 9 * DAY_MS + 10 * HOUR_MS;

/** `count` older alpha commits, one per day back from day -9 (each its own date group). */
const history = (count: number): FakeGitHubCommit[] =>
	Array.from({ length: count }, (_, index) => ({
		sha: (index + 1).toString(16).padStart(40, "0"),
		message: `alpha: history commit ${String(index + 1)}`,
		date: new Date(HISTORY_END_MS - index * DAY_MS).toISOString(),
	}));

/**
 * Three repos on distinct days (newest first: secret, beta, alpha):
 * - `alpha` (public): three standalone commits + one merged PR carrying a fourth commit
 *   (+ `history_commits` older daily commits, for pages that need `has_more`);
 * - `beta` (public): one standalone commit + one merged PR carrying two commits;
 * - `secret` (private): one standalone commit + one open PR.
 */
export const media_github_account = (
	username: string,
	options: { history_commits?: number } = {},
): FakeGitHubAccount => ({
	username,
	repos: [
		{
			owner: username,
			name: "alpha",
			is_private: false,
			pushed_at: at(-5, 12),
			commits: [
				...history(options.history_commits ?? 0),
				commit("a", at(-8, 10), "alpha: first standalone commit"),
				commit("b", at(-7, 10), "alpha: second standalone commit"),
				commit("c", at(-6, 10), "alpha: third standalone commit"),
				commit("d", at(-5, 9), "alpha: commit landed by PR #1"),
			],
			pulls: [
				{
					number: 1,
					title: "alpha: feature PR",
					state: "closed",
					updated_at: at(-5, 12),
					merged_at: at(-5, 12),
					commit_shas: ["d".repeat(40)],
				},
			],
		},
		{
			owner: username,
			name: "beta",
			is_private: false,
			pushed_at: at(-2, 12),
			commits: [
				commit("e", at(-4, 10), "beta: standalone commit"),
				commit("f", at(-3, 10), "beta: PR commit one"),
				commit("1", at(-3, 11), "beta: PR commit two"),
			],
			pulls: [
				{
					number: 7,
					title: "beta: feature PR",
					state: "closed",
					updated_at: at(-2, 12),
					merged_at: at(-2, 12),
					commit_shas: ["f".repeat(40), "1".repeat(40)],
				},
			],
		},
		{
			owner: username,
			name: "secret",
			is_private: true,
			pushed_at: at(0, 12),
			commits: [commit("2", at(-1, 10), "secret: private commit")],
			pulls: [
				{
					number: 3,
					title: "secret: private PR",
					state: "open",
					updated_at: at(0, 12),
					merged_at: null,
					commit_shas: [],
				},
			],
		},
	],
});
