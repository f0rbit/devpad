import type { GitHubIssue } from "./app-provider.js";
import type { MirrorIssue } from "./mirror.js";

export type IssueSource = { repo_id: number; repo: string };

/** Pure GitHub REST issue -> mirror input. Repo identity comes from the caller (the issue payload doesn't carry the numeric repo id). */
export const to_mirror_issue = (issue: GitHubIssue, source: IssueSource): MirrorIssue => ({
	repo_id: source.repo_id,
	repo: source.repo,
	number: issue.number,
	title: issue.title,
	body: issue.body,
	url: issue.html_url,
	node_id: issue.node_id,
	state: issue.state,
	state_reason: issue.state_reason,
	labels: issue.labels,
	author_login: issue.author_login,
	author_association: issue.author_association,
	comments: issue.comments,
	gh_updated_at: issue.updated_at,
	closed_at: issue.closed_at,
});
