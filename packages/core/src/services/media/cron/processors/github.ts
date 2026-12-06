import type {
	GitHubMetaStore,
	GitHubRepoCommitsStore,
	GitHubRepoPRsStore,
	GitHubRepoSyncState,
	GitHubSyncState,
} from "@devpad/schema/media";
import type { Backend, CorpusError } from "@f0rbit/corpus";
import { err, ok, type Result } from "@f0rbit/corpus";
import { createLogger } from "../../../../utils/logger";
import { mergeByKey } from "../../merge";
import type { GitHubFetchInput, GitHubFetchResult, GitHubRateLimitSnapshot } from "../../platforms/github";
import type { ProviderError } from "../../platforms/types";
import { store } from "../../storage";
import { formatFetchError, type ProcessError } from "../platform-processor";

const log = createLogger("cron:github");

export type GitHubProcessResult = {
	account_id: string;
	meta_version: string;
	commit_stores: Array<{ owner: string; repo: string; version: string }>;
	pr_stores: Array<{ owner: string; repo: string; version: string }>;
	rate_limit: GitHubRateLimitSnapshot;
	stats: {
		repos_processed: number;
		repos_skipped: number;
		repos_failed: number;
		total_commits: number;
		total_prs: number;
		new_commits: number;
		new_prs: number;
		stopped_early: "quota_reserve" | "rate_limited" | null;
	};
};

const mergeCommits = (
	existing: GitHubRepoCommitsStore | null,
	incoming: GitHubRepoCommitsStore,
): { merged: GitHubRepoCommitsStore; newCount: number } => {
	const { merged: commits, newCount } = mergeByKey(existing?.commits, incoming.commits, (c) => c.sha);
	return {
		merged: {
			owner: incoming.owner,
			repo: incoming.repo,
			branches: [...new Set([...(existing?.branches ?? []), ...incoming.branches])],
			commits,
			total_commits: commits.length,
			fetched_at: incoming.fetched_at,
		},
		newCount,
	};
};

// prefer: "incoming" — a PR re-fetched this run (state/title/commits changed)
// must replace its stored copy, not lose to the stale one.
const mergePRs = (
	existing: GitHubRepoPRsStore | null,
	incoming: GitHubRepoPRsStore,
): { merged: GitHubRepoPRsStore; newCount: number } => {
	const { merged: pull_requests, newCount } = mergeByKey(
		existing?.pull_requests,
		incoming.pull_requests,
		(pr) => String(pr.number),
		{ prefer: "incoming" },
	);
	return {
		merged: {
			owner: incoming.owner,
			repo: incoming.repo,
			pull_requests,
			total_prs: pull_requests.length,
			fetched_at: incoming.fetched_at,
		},
		newCount,
	};
};

type GitHubProvider = {
	fetch(token: string, input?: GitHubFetchInput): Promise<Result<GitHubFetchResult, ProviderError>>;
};

type RepoStoreStats = { owner: string; repo: string; version: string; newCount: number; total: number };

type PrevSyncState = { meta: GitHubMetaStore | null; sync_state: GitHubSyncState | null };

const store_failure = (
	account_id: string,
	operation: string,
	error: CorpusError,
	repo?: string,
): Result<never, ProcessError> => {
	log.error("GitHub store operation failed", { account_id, operation, repo, error });
	return err({ kind: "store_failed", message: `GitHub ${operation} failed: ${error.kind}` });
};

// not_found is the only "no previous data" signal. Any other read failure is
// surfaced: treating it as a cold sync would refetch every repo AND advance
// sync_state from nothing, silently discarding stored history (#163 quota).
const read_latest = async <T>(
	account_id: string,
	operation: string,
	s: { get_latest: () => Promise<Result<{ data: T }, CorpusError>> },
	repo?: string,
): Promise<Result<T | null, ProcessError>> => {
	const latest = await s.get_latest();
	if (latest.ok) return ok(latest.value.data);
	if (latest.error.kind === "not_found") return ok(null);
	return store_failure(account_id, operation, latest.error, repo);
};

const loadPrevState = async (backend: Backend, accountId: string): Promise<Result<PrevSyncState, ProcessError>> => {
	const metaResult = store.github.meta(backend, accountId);
	if (!metaResult.ok) return store_failure(accountId, "meta_create", metaResult.error);

	const meta = await read_latest(accountId, "meta_read", metaResult.value.store);
	if (!meta.ok) return meta;
	return ok({ meta: meta.value, sync_state: meta.value?.sync_state ?? null });
};

// Repos fully fetched this run advance to the freshly-observed pushed_at;
// everything else (unchanged, over the per-run cap, quota-stopped, or partially
// failed) keeps its previous state so the next run picks it up.
const buildSyncState = (
	meta: GitHubMetaStore,
	completed: string[],
	prevState: GitHubSyncState | null,
): GitHubSyncState => {
	const now = new Date().toISOString();
	const completedSet = new Set(completed);
	const prevRepos: Partial<Record<string, GitHubRepoSyncState>> = prevState?.repos ?? {};

	const repos: GitHubSyncState["repos"] = {};
	for (const repo of meta.repositories) {
		const prev = prevRepos[repo.full_name];
		if (completedSet.has(repo.full_name)) {
			repos[repo.full_name] = { pushed_at: repo.pushed_at, synced_at: now };
		} else if (prev) {
			repos[repo.full_name] = prev;
		}
	}

	return { repos, updated_at: now };
};

const storeMeta = async (
	backend: Backend,
	accountId: string,
	meta: GitHubMetaStore,
): Promise<Result<string, ProcessError>> => {
	const metaResult = store.github.meta(backend, accountId);
	if (!metaResult.ok) return store_failure(accountId, "meta_create", metaResult.error);
	const put = await metaResult.value.store.put(meta);
	if (!put.ok) return store_failure(accountId, "meta_put", put.error);
	return ok(put.value.version);
};

const storeCommits = async (
	backend: Backend,
	accountId: string,
	owner: string,
	repo: string,
	incoming: GitHubRepoCommitsStore,
): Promise<Result<RepoStoreStats, ProcessError>> => {
	const full_name = `${owner}/${repo}`;
	const storeResult = store.github.commits(backend, accountId, owner, repo);
	if (!storeResult.ok) return store_failure(accountId, "commits_create", storeResult.error, full_name);

	const s = storeResult.value.store;
	const existing = await read_latest(accountId, "commits_read", s, full_name);
	if (!existing.ok) return existing;

	const { merged, newCount } = mergeCommits(existing.value, incoming);
	const put = await s.put(merged);
	if (!put.ok) return store_failure(accountId, "commits_put", put.error, full_name);

	log.debug("Stored commits", { owner, repo, new: newCount, total: merged.total_commits });
	return ok({ owner, repo, version: put.value.version, newCount, total: merged.total_commits });
};

const storePRs = async (
	backend: Backend,
	accountId: string,
	owner: string,
	repo: string,
	incoming: GitHubRepoPRsStore,
): Promise<Result<RepoStoreStats, ProcessError>> => {
	const full_name = `${owner}/${repo}`;
	const storeResult = store.github.prs(backend, accountId, owner, repo);
	if (!storeResult.ok) return store_failure(accountId, "prs_create", storeResult.error, full_name);

	const s = storeResult.value.store;
	const existing = await read_latest(accountId, "prs_read", s, full_name);
	if (!existing.ok) return existing;

	const { merged, newCount } = mergePRs(existing.value, incoming);
	const put = await s.put(merged);
	if (!put.ok) return store_failure(accountId, "prs_put", put.error, full_name);

	log.debug("Stored PRs", { owner, repo, new: newCount, total: merged.total_prs });
	return ok({ owner, repo, version: put.value.version, newCount, total: merged.total_prs });
};

export async function processGitHubAccount(
	backend: Backend,
	accountId: string,
	token: string,
	provider: GitHubProvider,
): Promise<Result<GitHubProcessResult, ProcessError>> {
	log.info("Processing account", { account_id: accountId });

	const prevState = await loadPrevState(backend, accountId);
	if (!prevState.ok) return prevState;
	const fetchInput: GitHubFetchInput = { sync_state: prevState.value.sync_state, previous_meta: prevState.value.meta };

	const fetchResult = await provider.fetch(token, fetchInput);
	if (!fetchResult.ok) {
		return err(formatFetchError("GitHub", fetchResult.error));
	}

	const { meta: freshMeta, repos, completed, skipped, rate_limit, stopped_early } = fetchResult.value;

	const commitStores: Array<{ owner: string; repo: string; version: string }> = [];
	const prStores: Array<{ owner: string; repo: string; version: string }> = [];
	const failed_repos = new Set<string>();
	let totalCommits = 0;
	let totalPRs = 0;
	let newCommits = 0;
	let newPRs = 0;

	for (const [fullName, data] of repos) {
		const [owner, repo] = fullName.split("/");
		if (!owner || !repo) continue;

		const commitResult = await storeCommits(backend, accountId, owner, repo, data.commits);
		if (commitResult.ok) {
			commitStores.push({ owner, repo, version: commitResult.value.version });
			totalCommits += commitResult.value.total;
			newCommits += commitResult.value.newCount;
		} else {
			failed_repos.add(fullName);
		}

		const prResult = await storePRs(backend, accountId, owner, repo, data.prs);
		if (prResult.ok) {
			prStores.push({ owner, repo, version: prResult.value.version });
			totalPRs += prResult.value.total;
			newPRs += prResult.value.newCount;
		} else {
			failed_repos.add(fullName);
		}
	}

	// The meta store is written LAST, and a repo only advances its sync_state
	// once both of its stores persisted — a failed put must be refetched next
	// run, never skipped as "already synced".
	const persisted = completed.filter((full_name) => !failed_repos.has(full_name));
	const meta: GitHubMetaStore = {
		...freshMeta,
		sync_state: buildSyncState(freshMeta, persisted, prevState.value.sync_state),
	};
	const metaVersion = await storeMeta(backend, accountId, meta);
	if (!metaVersion.ok) return metaVersion;

	log.info("Processing complete", {
		account_id: accountId,
		repos: repos.size,
		skipped: skipped.length,
		failed: failed_repos.size,
		total_commits: totalCommits,
		new_commits: newCommits,
		total_prs: totalPRs,
		new_prs: newPRs,
		stopped_early,
	});

	return ok({
		account_id: accountId,
		meta_version: metaVersion.value,
		commit_stores: commitStores,
		pr_stores: prStores,
		rate_limit,
		stats: {
			repos_processed: repos.size,
			repos_skipped: skipped.length,
			repos_failed: failed_repos.size,
			total_commits: totalCommits,
			total_prs: totalPRs,
			new_commits: newCommits,
			new_prs: newPRs,
			stopped_early,
		},
	});
}
