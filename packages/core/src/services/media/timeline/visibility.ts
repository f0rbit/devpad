import type { FilterItemType, ProfileFilter, SetRepoVisibilityInput } from "@devpad/schema/media";

export type RepoDefault = "hidden" | "visible";

/** GitHub repo items render only when an include repo rule matches. No per-profile override exists. */
export const GITHUB_REPO_DEFAULT: RepoDefault = "hidden";

export const FILTER_ITEM_TYPES: readonly FilterItemType[] = ["commit", "pull_request"];

export type RepoRule = Pick<ProfileFilter, "filter_type" | "filter_value" | "item_type">;

export const is_repo_rule = (filter: Pick<ProfileFilter, "filter_key">): boolean => filter.filter_key === "repo";

export const same_repo = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

const rule_matches = (rule: RepoRule, repo: string, item_type: FilterItemType): boolean =>
	same_repo(rule.filter_value, repo) && (rule.item_type === null || rule.item_type === item_type);

const default_visible = (repo_default: RepoDefault): boolean => repo_default === "visible";

/**
 * Decides whether a GitHub item of `item_type` in `repo` renders, given the repo rules of
 * the account the item came from:
 * 1. an exclude rule for the repo (item_type null or equal) hides it — hide wins;
 * 2. otherwise an include rule for the repo (item_type null or equal) shows it;
 * 3. otherwise GITHUB_REPO_DEFAULT decides (hidden).
 */
export const repo_visibility = (
	repo_rules: readonly RepoRule[],
	repo: string,
	item_type: FilterItemType,
	repo_default: RepoDefault = GITHUB_REPO_DEFAULT,
): boolean => {
	const matching = repo_rules.filter((rule) => rule_matches(rule, repo, item_type));
	if (matching.some((rule) => rule.filter_type === "exclude")) return false;
	if (matching.some((rule) => rule.filter_type === "include")) return true;
	return default_visible(repo_default);
};

/** True when no item type of `repo` can render — its corpus stores need not be loaded. */
export const fully_hidden = (repo_rules: readonly RepoRule[], repo: string): boolean =>
	FILTER_ITEM_TYPES.every((item_type) => !repo_visibility(repo_rules, repo, item_type));

/**
 * The include rows that represent a panel state: visible + both types = one row with
 * item_type null; one type = one row with that type; not visible = no rows.
 */
export const include_rows_for = (input: SetRepoVisibilityInput): Array<{ item_type: FilterItemType | null }> => {
	if (!input.visible) return [];
	if (input.commits && input.pull_requests) return [{ item_type: null }];
	if (input.commits) return [{ item_type: "commit" }];
	if (input.pull_requests) return [{ item_type: "pull_request" }];
	return [];
};
