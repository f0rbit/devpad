/**
 * The GitHub App REST fake for the WORKERD integration target. The bun
 * target injects `InMemoryGitHubAppProvider` (which never touches fetch);
 * the workerd target runs the REAL `http_github_app_provider`, whose calls
 * land in the harness `outbound` handler — this module answers them from
 * the SAME `InMemoryGitHubAppState` both targets seed, so a test file's
 * fixtures behave identically either way.
 *
 * Semantics mirror the in-memory provider (and GitHub's wire shapes, which
 * the HTTP provider Zod-parses): user tokens are `ghu_<github user id>`,
 * installation tokens are minted as `gho_<installation id>_<seq>`, ETags
 * 304 like GitHub, and every response carries plausible rate headers.
 */

import type { GitHubIssue, InMemoryGitHubAppState } from "@devpad/core/services/github/app-provider";

const GITHUB_API_ORIGIN = "https://api.github.com";
const GITHUB_LOGIN_TOKEN_PATH = "/login/oauth/access_token";

/**
 * `state.issues` holds the provider's POST-PARSE `GitHubIssue` shape (the
 * in-memory provider hands it straight to the mirror code). GitHub's raw
 * wire shape carries `user` and PRs carry a `pull_request` key instead —
 * convert back so the HTTP provider's Zod parse (workerd target) accepts
 * what the fake serves.
 */
const to_wire_issue = (issue: GitHubIssue): Record<string, unknown> => {
	const { author_login, is_pull_request, ...rest } = issue;
	return {
		...rest,
		user: author_login === null ? null : { login: author_login },
		...(is_pull_request ? { pull_request: { url: issue.html_url } } : {}),
	};
};

let installation_token_seq = 0;

const bearer_of = (request: Request): string | null => {
	const header = request.headers.get("authorization");
	if (header === null) return null;
	const match = /^Bearer\s+(.+)$/.exec(header.trim());
	return match?.[1] ?? null;
};

const user_id_of_token = (token: string): number | null => {
	const match = /^ghu_(\d+)$/.exec(token);
	return match === null ? null : Number(match[1]);
};

const installation_id_of_token = (token: string): number | null => {
	const match = /^gho_(\d+)_\d+$/.exec(token);
	return match === null ? null : Number(match[1]);
};

const etag_for = (issues: Array<{ id: number }>): string =>
	`"${String(issues.length)}-${issues.map((issue) => issue.id).join(",")}"`;

const rate_headers = (remaining = 5000, reset = Math.floor(Date.now() / 1000) + 3600): Record<string, string> => ({
	"x-ratelimit-remaining": String(remaining),
	"x-ratelimit-limit": "5000",
	"x-ratelimit-reset": String(reset),
});

const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
	Response.json(body, { status, headers: { ...rate_headers(), ...headers } });

const issues_page = (
	state: InMemoryGitHubAppState,
	request: Request,
	url: URL,
	token_installation: number | null,
): Response | null => {
	const match = /^\/repos\/([^/]+)\/([^/]+)\/issues$/.exec(url.pathname);
	if (match === null || token_installation === null) return null;
	const repo = `${match[1]}/${match[2]}`;
	const all = state.issues.get(repo) ?? [];

	// A matching If-None-Match (the ETag validates the page-1 request) costs
	// no quota and has no body, exactly like GitHub.
	const current_etag = etag_for(all);
	if (request.headers.get("if-none-match") === current_etag) {
		return new Response(null, { status: 304, headers: rate_headers() });
	}

	const params = url.searchParams;
	const state_filter = params.get("state") ?? "open";
	const since = params.get("since");
	const since_ms = since !== null ? Date.parse(since) : Number.NaN;
	const filtered = all.filter((issue) => {
		if (state_filter !== "all" && issue.state !== state_filter) return false;
		if (!Number.isNaN(since_ms) && Date.parse(issue.updated_at) < since_ms) return false;
		return true;
	});

	const page = Number(params.get("page") ?? "1");
	const start = (page - 1) * 100;
	const page_issues = filtered.slice(start, start + 100);
	const next_page = start + 100 < filtered.length ? page + 1 : null;
	const headers: Record<string, string> = { etag: current_etag };
	if (next_page !== null) {
		const next_url = new URL(url.toString());
		next_url.searchParams.set("page", String(next_page));
		headers.link = `<${next_url.toString()}>; rel="next"`;
	}
	return json(page_issues.map(to_wire_issue), 200, headers);
};

/**
 * Answers one request if it belongs to the GitHub App surface, else `null`
 * (the caller falls through to the other fakes).
 */
export const github_app_fake_response = async (
	state: InMemoryGitHubAppState,
	request: Request,
): Promise<Response | null> => {
	const url = new URL(request.url);

	// The OAuth code exchange. The MEDIA OAuth fake posts form-encoded to the
	// same URL — this fake only takes the JSON-encoded App exchange.
	if (url.origin === "https://github.com" && url.pathname === GITHUB_LOGIN_TOKEN_PATH) {
		const content_type = request.headers.get("content-type") ?? "";
		if (!content_type.includes("application/json") || request.method !== "POST") return null;
		const raw: unknown = await request.json();
		const body = raw as { code?: string };
		const github_user_id = body.code !== undefined ? state.codes.get(body.code) : undefined;
		if (github_user_id === undefined)
			return json({ error: "bad_verification_code", error_description: "code unknown" }, 400);
		return json({ access_token: `ghu_${String(github_user_id)}`, token_type: "bearer" });
	}

	if (url.origin !== GITHUB_API_ORIGIN) return null;
	const bearer = bearer_of(request);
	if (bearer === null) return null;

	if (url.pathname === "/user" && bearer.startsWith("ghu_")) {
		const user_id = user_id_of_token(bearer);
		const user = user_id === null ? undefined : state.users.find((candidate) => candidate.id === user_id);
		if (user === undefined) return json({ message: "Bad credentials" }, 401);
		return json(user);
	}

	if (url.pathname === "/user/installations" && bearer.startsWith("ghu_")) {
		const user_id = user_id_of_token(bearer);
		if (user_id === null) return json({ message: "Bad credentials" }, 401);
		const ids = state.installations_by_user.get(user_id) ?? [];
		return json({
			total_count: ids.length,
			installations: ids.flatMap((id) => {
				const installation = state.installations.get(id);
				return installation !== undefined ? [installation] : [];
			}),
		});
	}

	const membership_match = /^\/user\/memberships\/orgs\/([^/]+)$/.exec(url.pathname);
	if (membership_match !== null && bearer.startsWith("ghu_")) {
		const user_id = user_id_of_token(bearer);
		const org = decodeURIComponent(membership_match[1]);
		const role = user_id === null ? undefined : state.org_roles.get(org)?.get(user_id);
		if (role === undefined) return json({ message: "Not Found" }, 404);
		return json({ role, state: "active", organization: { login: org } });
	}

	const installation_match = /^\/app\/installations\/(\d+)(\/access_tokens)?$/.exec(url.pathname);
	if (installation_match !== null) {
		const installation_id = Number(installation_match[1]);
		const installation = state.installations.get(installation_id);
		if (installation === undefined) return json({ message: "Not Found" }, 404);
		if (!url.pathname.endsWith("/access_tokens")) return json(installation);
		installation_token_seq += 1;
		return json({
			token: `gho_${String(installation_id)}_${String(installation_token_seq)}`,
			expires_at: new Date(Date.now() + 3600_000).toISOString(),
			permissions: installation.permissions,
		});
	}

	if (url.pathname === "/installation/repositories") {
		const token_installation = installation_id_of_token(bearer);
		if (token_installation === null) return json({ message: "Bad credentials" }, 401);
		const repositories = state.repos.get(token_installation) ?? [];
		return json({ total_count: repositories.length, repositories });
	}

	if (url.pathname.endsWith("/issues")) {
		const token_installation = installation_id_of_token(bearer);
		return issues_page(state, request, url, token_installation);
	}

	return null;
};
