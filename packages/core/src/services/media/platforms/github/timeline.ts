import {
	errors,
	type GitHubRepoCommit,
	type GitHubRepoPR,
	type StoreError,
	type TimelineItem,
} from "@devpad/schema/media";
import { type Backend, type CorpusError, ok, type Result, type Store } from "@f0rbit/corpus";
import { createLogger } from "../../../../utils/logger";
import { store } from "../../storage";
import { truncate } from "../../utils";

const log = createLogger("platforms:github:timeline");

export type CommitWithRepo = GitHubRepoCommit & { repo_name: string };
export type PRWithRepo = GitHubRepoPR & { repo_name: string };

export type GitHubTimelineData = {
	commits: CommitWithRepo[];
	prs: PRWithRepo[];
};

/** Decides from a repo's `owner/name` whether its stores are read at all. */
export type RepoPredicate = (full_name: string) => boolean;

const include_all: RepoPredicate = () => true;

export const loadGitHubData = async (
	backend: Backend,
	accountId: string,
	repo_predicate: RepoPredicate = include_all,
): Promise<GitHubTimelineData> => {
	const commits: CommitWithRepo[] = [];
	const prs: PRWithRepo[] = [];

	const wanted = ({ owner, repo }: { owner: string; repo: string }): boolean => repo_predicate(`${owner}/${repo}`);

	const commitStores = (await store.github.list.commits(backend, accountId)).filter(wanted);

	await Promise.all(
		commitStores.map(async ({ owner, repo }: { owner: string; repo: string }) => {
			const storeResult = store.github.commits(backend, accountId, owner, repo);
			if (!storeResult.ok) return;

			const snapshotResult = await storeResult.value.store.get_latest();
			if (!snapshotResult.ok) return;

			const fullName = `${owner}/${repo}`;
			for (const commit of snapshotResult.value.data.commits) {
				commits.push({ ...commit, repo_name: fullName });
			}
		}),
	);

	const prStores = (await store.github.list.prs(backend, accountId)).filter(wanted);

	await Promise.all(
		prStores.map(async ({ owner, repo }: { owner: string; repo: string }) => {
			const storeResult = store.github.prs(backend, accountId, owner, repo);
			if (!storeResult.ok) return;

			const snapshotResult = await storeResult.value.store.get_latest();
			if (!snapshotResult.ok) return;

			const fullName = `${owner}/${repo}`;
			for (const pr of snapshotResult.value.data.pull_requests) {
				prs.push({ ...pr, repo_name: fullName });
			}
		}),
	);

	log.info("Loaded GitHub data", { account_id: accountId, commits: commits.length, prs: prs.length });
	return { commits, prs };
};

export type GitHubRepoSummary = {
	full_name: string;
	is_private: boolean;
	pushed_at: string | null;
	commits: number;
	pull_requests: number;
};

const read_failed = (operation: string, error: CorpusError, account_id: string): Result<never, StoreError> =>
	errors.storeError(operation, error.kind, { account_id });

const count_latest = async <T>(
	store_result: Result<{ store: Store<T> }, CorpusError>,
	count: (data: T) => number,
): Promise<Result<number, CorpusError>> => {
	if (!store_result.ok) return store_result;
	const latest = await store_result.value.store.get_latest();
	if (latest.ok) return ok(count(latest.value.data));
	if (latest.error.kind === "not_found") return ok(0);
	return latest;
};

/** Every repo in the account's meta store with its stored commit and PR counts. */
export const loadGitHubRepoSummaries = async (
	backend: Backend,
	account_id: string,
): Promise<Result<GitHubRepoSummary[], StoreError>> => {
	const meta_store = store.github.meta(backend, account_id);
	if (!meta_store.ok) return read_failed("github_meta_read", meta_store.error, account_id);

	const meta = await meta_store.value.store.get_latest();
	if (!meta.ok) {
		if (meta.error.kind === "not_found") return ok([]);
		return read_failed("github_meta_read", meta.error, account_id);
	}

	const summaries = await Promise.all(
		meta.value.data.repositories.map(async (repo): Promise<Result<GitHubRepoSummary, StoreError>> => {
			const [commits, pull_requests] = await Promise.all([
				count_latest(store.github.commits(backend, account_id, repo.owner, repo.name), (d) => d.commits.length),
				count_latest(store.github.prs(backend, account_id, repo.owner, repo.name), (d) => d.pull_requests.length),
			]);
			if (!commits.ok) return read_failed("github_commits_read", commits.error, account_id);
			if (!pull_requests.ok) return read_failed("github_prs_read", pull_requests.error, account_id);
			return ok({
				full_name: `${repo.owner}/${repo.name}`,
				is_private: repo.is_private,
				pushed_at: repo.pushed_at,
				commits: commits.value,
				pull_requests: pull_requests.value,
			});
		}),
	);

	const values: GitHubRepoSummary[] = [];
	for (const summary of summaries) {
		if (!summary.ok) return summary;
		values.push(summary.value);
	}
	return ok(values);
};

export const normalizeGitHub = (data: GitHubTimelineData): TimelineItem[] => {
	const items: TimelineItem[] = [];

	for (const commit of data.commits) {
		items.push({
			id: `github:commit:${commit.repo_name}:${commit.sha.slice(0, 7)}`,
			platform: "github",
			type: "commit",
			timestamp: commit.author_date,
			title: truncate(commit.message),
			url: commit.url,
			payload: {
				type: "commit",
				sha: commit.sha,
				message: commit.message,
				repo: commit.repo_name,
				branch: commit.branch,
				additions: commit.additions,
				deletions: commit.deletions,
				files_changed: commit.files_changed,
			},
		});
	}

	log.debug("Normalized GitHub commits", { count: data.commits.length });

	for (const pr of data.prs) {
		items.push({
			id: `github:pr:${pr.repo_name}:${String(pr.number)}`,
			platform: "github",
			type: "pull_request",
			timestamp: pr.merged_at ?? pr.updated_at,
			title: pr.title,
			url: pr.url,
			payload: {
				type: "pull_request",
				repo: pr.repo_name,
				number: pr.number,
				title: pr.title,
				state: pr.state,
				action: pr.state,
				head_ref: pr.head_ref,
				base_ref: pr.base_ref,
				additions: pr.additions,
				deletions: pr.deletions,
				changed_files: pr.changed_files,
				commit_shas: pr.commit_shas,
				merge_commit_sha: pr.merge_commit_sha,
				commits: [],
			},
		});
	}

	log.debug("Normalized GitHub PRs", { count: data.prs.length });
	log.info("GitHub normalization complete", { total_items: items.length });
	return items;
};
