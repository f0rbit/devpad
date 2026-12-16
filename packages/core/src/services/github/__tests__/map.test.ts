import { describe, expect, test } from "bun:test";
import { github_issue_schema } from "../app-provider.js";
import { to_mirror_issue } from "../map.js";

describe("to_mirror_issue", () => {
	test("maps a parsed GitHub issue onto the mirror shape", () => {
		const issue = github_issue_schema.parse({
			id: 1,
			number: 12,
			node_id: "I_abc",
			title: "Fix it",
			body: null,
			state: "closed",
			state_reason: "completed",
			labels: ["bug", { name: "p1" }],
			user: { login: "octocat" },
			author_association: "MEMBER",
			comments: 3,
			html_url: "https://github.com/acme/widgets/issues/12",
			updated_at: "2026-12-14T10:00:00Z",
			closed_at: "2026-12-14T10:00:00Z",
		});

		expect(to_mirror_issue(issue, { repo_id: 77, repo: "acme/widgets" })).toEqual({
			repo_id: 77,
			repo: "acme/widgets",
			number: 12,
			title: "Fix it",
			body: null,
			url: "https://github.com/acme/widgets/issues/12",
			node_id: "I_abc",
			state: "closed",
			state_reason: "completed",
			labels: ["bug", "p1"],
			author_login: "octocat",
			author_association: "MEMBER",
			comments: 3,
			gh_updated_at: "2026-12-14T10:00:00Z",
			closed_at: "2026-12-14T10:00:00Z",
		});
	});

	test("a ghost author maps to null", () => {
		const issue = github_issue_schema.parse({
			id: 2,
			number: 1,
			node_id: "I_x",
			title: "t",
			body: "b",
			state: "open",
			state_reason: null,
			labels: [],
			user: null,
			author_association: "NONE",
			comments: 0,
			html_url: "https://github.com/a/b/issues/1",
			updated_at: "2026-12-14T10:00:00Z",
			closed_at: null,
		});
		expect(to_mirror_issue(issue, { repo_id: 1, repo: "a/b" }).author_login).toBeNull();
	});
});
