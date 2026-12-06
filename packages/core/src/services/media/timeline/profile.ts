import {
	accounts,
	type CommitGroup,
	type DateGroup,
	errors,
	type NotFoundError,
	type Payload,
	type Platform,
	type Profile,
	type ProfileFilter,
	profileFilters,
	profiles,
	type ProfileTimelineMeta,
	type ProfileTimelineResponse,
	type StoreError,
	type TimelineDate,
	type TimelineItem,
} from "@devpad/schema/media";
import type { Backend } from "@f0rbit/corpus";
import { ok, type Result } from "@f0rbit/corpus";
import { and, eq } from "drizzle-orm";
import { batchedQuery } from "../../batch.js";
import { createLogger } from "../../../utils/logger";
import type { Database } from "../db";
import { groupByDate, groupCommits } from "./grouping";
import { loadGitHubData, loadRedditData, loadTwitterData } from "./loaders";
import { normalizeGitHub, normalizeReddit, normalizeTwitter } from "./normalizers";
import { fully_hidden, is_repo_rule, type RepoRule, repo_visibility } from "./visibility";

const log = createLogger("timeline:profile");

type ProfileTimelineOptions = {
	db: Database;
	backend: Backend;
	profileId: string;
	limit?: number;
	/** Exclusive upper bound on the date group key. */
	before?: TimelineDate;
	/** Inclusive lower bound on the date group key. */
	since?: TimelineDate;
};

type ProfileMeta = ProfileTimelineMeta;

type ProfileTimelineResult = ProfileTimelineResponse;

type ProfileSettings = {
	profile: Profile;
	accountIds: string[];
	filters: ProfileFilter[];
};

type ProfileTimelineError = NotFoundError | StoreError;

type AccountInfo = {
	id: string;
	platform: Platform;
	platform_user_id: string | null;
};

type TimelineEntry = TimelineItem | CommitGroup;

const isCommitGroup = (entry: TimelineEntry): entry is CommitGroup => entry.type === "commit_group";

export async function loadProfileSettings(db: Database, profileId: string): Promise<ProfileSettings | null> {
	const profile = await db.select().from(profiles).where(eq(profiles.id, profileId)).get();

	if (!profile) return null;

	const profileAccounts = await db
		.select({ id: accounts.id })
		.from(accounts)
		.where(and(eq(accounts.profile_id, profileId), eq(accounts.is_active, true)));

	const accountIds = profileAccounts.map((a) => a.id);

	const filterRows = await db.select().from(profileFilters).where(eq(profileFilters.profile_id, profileId));

	log.debug("Loaded profile settings", {
		profile_id: profileId,
		account_count: accountIds.length,
		filters: filterRows.length,
	});

	return {
		profile,
		accountIds,
		filters: filterRows,
	};
}

// === Repo rules (GitHub visibility) ===

type RepoRulesByAccount = Map<string, RepoRule[]>;

const group_repo_rules = (filters: readonly ProfileFilter[]): RepoRulesByAccount => {
	const grouped: RepoRulesByAccount = new Map();
	for (const filter of filters.filter(is_repo_rule)) {
		grouped.set(filter.account_id, [...(grouped.get(filter.account_id) ?? []), filter]);
	}
	return grouped;
};

/**
 * Pre-grouping: a commit is kept when its repo shows commits OR pull requests — a visible PR
 * carries its own commits. Commits that end up in the standalone stream are re-checked after
 * grouping by `drop_hidden_commit_stream`.
 */
const github_item_loaded = (item: TimelineItem, repo_rules: readonly RepoRule[]): boolean => {
	switch (item.payload.type) {
		case "commit":
			return !fully_hidden(repo_rules, item.payload.repo);
		case "pull_request":
			return repo_visibility(repo_rules, item.payload.repo, "pull_request");
		case "post":
		case "video":
		case "task":
		case "comment":
			return false;
	}
};

// === Other (non-repo) filters — keyword, subreddit, twitter_account ===

type FilterMatcher = (item: TimelineItem) => boolean;

const subreddit_of = (payload: Payload): string | undefined =>
	payload.type === "post" || payload.type === "comment" ? payload.subreddit : undefined;

const author_of = (payload: Payload): string | undefined =>
	payload.type === "post" || payload.type === "comment" ? payload.author_handle : undefined;

const body_of = (payload: Payload): string => {
	switch (payload.type) {
		case "post":
		case "comment":
			return payload.content;
		case "commit":
			return payload.message;
		case "video":
		case "task":
		case "pull_request":
			return "";
	}
};

const createFilterMatcher = (filter: ProfileFilter): FilterMatcher => {
	const valueLower = filter.filter_value.toLowerCase();

	switch (filter.filter_key) {
		case "subreddit":
			return (item) => item.platform === "reddit" && subreddit_of(item.payload)?.toLowerCase() === valueLower;

		case "twitter_account":
			return (item) => item.platform === "twitter" && author_of(item.payload)?.toLowerCase() === valueLower;

		case "keyword":
			return (item) => [item.title, body_of(item.payload)].join(" ").toLowerCase().includes(valueLower);

		default:
			return () => false;
	}
};

type AccountFilters = { include: ProfileFilter[]; exclude: ProfileFilter[] };
type FiltersByAccount = Map<string, AccountFilters>;

const groupFiltersByAccount = (filters: readonly ProfileFilter[]): FiltersByAccount => {
	const grouped: FiltersByAccount = new Map();

	for (const filter of filters) {
		const existing = grouped.get(filter.account_id) ?? { include: [], exclude: [] };
		if (filter.filter_type === "include") {
			existing.include.push(filter);
		} else {
			existing.exclude.push(filter);
		}
		grouped.set(filter.account_id, existing);
	}

	return grouped;
};

const applyFiltersToItem = (item: TimelineItem, accountFilters: AccountFilters): boolean => {
	const { include, exclude } = accountFilters;

	if (exclude.some((f) => createFilterMatcher(f)(item))) return false;
	if (include.length > 0 && !include.some((f) => createFilterMatcher(f)(item))) return false;

	return true;
};

type AccountIdMap = Map<string, string>;

const loadAccountsForIds = async (db: Database, accountIds: string[]): Promise<AccountInfo[]> => {
	if (accountIds.length === 0) return [];

	// Chunked (1 fixed param on top of the id chunk: eq is_active) — the saved
	// profile's account list is user-configured and unbounded in principle.
	const rows = await batchedQuery(
		accountIds,
		(condition) =>
			db
				.select({
					id: accounts.id,
					platform: accounts.platform,
					platform_user_id: accounts.platform_user_id,
				})
				.from(accounts)
				.where(and(condition, eq(accounts.is_active, true))),
		accounts.id,
		1,
	);
	return rows;
};

// === Loading ===

const load_account_items = async (
	backend: Backend,
	account: AccountInfo,
	repo_rules: readonly RepoRule[],
): Promise<TimelineItem[]> => {
	switch (account.platform) {
		case "github": {
			// Fully hidden repos are never read — defence in depth, not the security boundary.
			const data = await loadGitHubData(backend, account.id, (repo) => !fully_hidden(repo_rules, repo));
			return normalizeGitHub(data).filter((item) => github_item_loaded(item, repo_rules));
		}
		case "reddit":
			return normalizeReddit(await loadRedditData(backend, account.id), "");
		case "twitter":
			return normalizeTwitter(await loadTwitterData(backend, account.id));
		case "bluesky":
		case "youtube":
		case "devpad":
			return [];
	}
};

type LoadedItems = { items: TimelineItem[]; account_ids: AccountIdMap };

const load_visible_items = async (
	backend: Backend,
	account_list: readonly AccountInfo[],
	repo_rules: RepoRulesByAccount,
): Promise<LoadedItems> => {
	const per_account = await Promise.all(
		account_list.map(async (account) => ({
			account_id: account.id,
			items: await load_account_items(backend, account, repo_rules.get(account.id) ?? []),
		})),
	);

	const account_ids: AccountIdMap = new Map();
	for (const { account_id, items } of per_account) {
		for (const item of items) account_ids.set(item.id, account_id);
	}

	return { items: per_account.flatMap(({ items }) => items), account_ids };
};

// === Post-grouping filters (non-repo) ===

const commit_stats = (item: TimelineItem): { additions: number; deletions: number; files: number } =>
	item.payload.type === "commit"
		? {
				additions: item.payload.additions ?? 0,
				deletions: item.payload.deletions ?? 0,
				files: item.payload.files_changed ?? 0,
			}
		: { additions: 0, deletions: 0, files: 0 };

const filter_commit_group = (group: CommitGroup, keep: (commit: TimelineItem) => boolean): CommitGroup | null => {
	const filteredCommits = group.commits.filter(keep);

	if (filteredCommits.length === 0) return null;

	const totals = filteredCommits.map(commit_stats).reduce(
		(acc, s) => ({
			additions: acc.additions + s.additions,
			deletions: acc.deletions + s.deletions,
			files: acc.files + s.files,
		}),
		{ additions: 0, deletions: 0, files: 0 },
	);

	return {
		...group,
		commits: filteredCommits,
		total_additions: totals.additions,
		total_deletions: totals.deletions,
		total_files_changed: totals.files,
	};
};

const filterTimelineEntries = (
	entries: TimelineEntry[],
	filters: readonly ProfileFilter[],
	accountIdMap: AccountIdMap,
): TimelineEntry[] => {
	if (filters.length === 0) return entries;

	const filtersByAccount = groupFiltersByAccount(filters);

	return entries
		.map((entry) => {
			if (isCommitGroup(entry)) {
				return filter_commit_group(entry, (commit) => {
					const accountId = accountIdMap.get(commit.id);
					if (!accountId) return true;

					const accountFilters = filtersByAccount.get(accountId);
					if (!accountFilters) return true;

					return applyFiltersToItem(commit, accountFilters);
				});
			}

			const accountId = accountIdMap.get(entry.id);
			if (!accountId) return entry;

			const accountFilters = filtersByAccount.get(accountId);
			if (!accountFilters) return entry;

			return applyFiltersToItem(entry, accountFilters) ? entry : null;
		})
		.filter((entry): entry is TimelineEntry => entry !== null);
};

/** "Commits off" hides the standalone commit stream: commit groups keep only commit-visible commits. */
const drop_hidden_commit_stream = (
	entries: TimelineEntry[],
	repo_rules: RepoRulesByAccount,
	accountIdMap: AccountIdMap,
): TimelineEntry[] =>
	entries
		.map((entry) => {
			if (!isCommitGroup(entry)) return entry;
			return filter_commit_group(entry, (commit) => {
				if (commit.payload.type !== "commit") return false;
				const rules = repo_rules.get(accountIdMap.get(commit.id) ?? "") ?? [];
				return repo_visibility(rules, commit.payload.repo, "commit");
			});
		})
		.filter((entry): entry is TimelineEntry => entry !== null);

// === Pagination ===

export type DateGroupPage = { groups: DateGroup[]; has_more: boolean; next_before: TimelineDate | null };

/**
 * Pages newest-first date groups. Groups are never split: a page takes whole groups until it
 * holds at least `limit` items, so `next_before` (the last group's date, exclusive) resumes
 * exactly where the page ended.
 */
export const paginate_date_groups = (
	groups: readonly DateGroup[],
	options: { limit?: number; before?: TimelineDate; since?: TimelineDate },
): DateGroupPage => {
	const { limit, before, since } = options;
	const in_window = groups.filter(
		(group) => (before === undefined || group.date < before) && (since === undefined || group.date >= since),
	);

	if (limit === undefined || limit <= 0) return { groups: in_window, has_more: false, next_before: null };

	const page: DateGroup[] = [];
	let item_count = 0;
	for (const group of in_window) {
		if (item_count >= limit) break;
		page.push(group);
		item_count += group.items.length;
	}

	const has_more = page.length < in_window.length;
	const last = page.at(-1);
	return { groups: page, has_more, next_before: has_more && last ? last.date : null };
};

const meta_for = (profile: Profile, page: Pick<DateGroupPage, "has_more" | "next_before">): ProfileMeta => ({
	profile_id: profile.id,
	profile_slug: profile.slug,
	profile_name: profile.name,
	generated_at: new Date().toISOString(),
	has_more: page.has_more,
	next_before: page.next_before,
});

export async function generateProfileTimeline(
	options: ProfileTimelineOptions,
): Promise<Result<ProfileTimelineResult, ProfileTimelineError>> {
	const { db, backend, profileId, limit, before, since } = options;

	log.info("Generating profile timeline", { profile_id: profileId, limit, before, since });

	const settings = await loadProfileSettings(db, profileId);
	if (!settings) {
		log.warn("Profile not found", { profile_id: profileId });
		return errors.notFound("profile", profileId);
	}

	const { profile, accountIds, filters } = settings;

	if (accountIds.length === 0) {
		log.info("No accounts for profile", { profile_id: profileId });
		return ok({ meta: meta_for(profile, { has_more: false, next_before: null }), data: { groups: [] } });
	}

	const accountList = await loadAccountsForIds(db, accountIds);
	const repo_rules = group_repo_rules(filters);
	const other_filters = filters.filter((filter) => !is_repo_rule(filter));

	const { items, account_ids } = await load_visible_items(backend, accountList, repo_rules);

	log.debug("Loaded timeline items", {
		profile_id: profileId,
		item_count: items.length,
		repo_rules: filters.length - other_filters.length,
		other_filters: other_filters.length,
	});

	const entries = drop_hidden_commit_stream(groupCommits(items), repo_rules, account_ids);
	const filteredEntries = filterTimelineEntries(entries, other_filters, account_ids);
	const page = paginate_date_groups(groupByDate(filteredEntries), { limit, before, since });

	log.info("Profile timeline generated", {
		profile_id: profileId,
		date_groups: page.groups.length,
		total_entries: filteredEntries.length,
		has_more: page.has_more,
	});

	return ok({ meta: meta_for(profile, page), data: { groups: page.groups } });
}

export type { ProfileTimelineOptions, ProfileTimelineResult, ProfileSettings, ProfileTimelineError, ProfileMeta };
