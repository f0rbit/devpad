/**
 * The GitHub App REST fake for the WORKERD integration target, plus the
 * SHARED test control surface both targets drive. The bun target injects the
 * in-memory provider (wrapped so it records into the same surface); the
 * workerd target runs the REAL `http_github_app_provider`, whose calls land
 * in the harness `outbound` handler — this module answers them from the SAME
 * `InMemoryGitHubAppState` both targets seed, so a test file's fixtures
 * behave identically either way.
 *
 * Target-independent knobs (`github_app_call_count`, `set_github_app_failure`)
 * work on BOTH targets because the workerd outbound handler runs in the bun
 * test process: the fake records every App-surface request it answers, and
 * the bun-side wrapper records every provider call it forwards. The failure
 * spec is deliberately HTTP-shaped (`{ status, message, retry_after? }`) —
 * the fake answers it verbatim while the wrapper translates it through the
 * same `build_error` the HTTP provider applies to real responses, so both
 * targets produce the identical provider error and route status. A provider
 * `not_configured` kind is NOT expressible over HTTP (the HTTP provider only
 * produces it from missing credentials, before any fetch), so failure tests
 * must stick to status-bearing specs.
 *
 * Semantics mirror the in-memory provider (and GitHub's wire shapes, which
 * the HTTP provider Zod-parses): user tokens are `ghu_<github user id>`,
 * installation tokens are minted as `gho_<installation id>_<seq>`, ETags
 * 304 like GitHub, issue creates land in the shared `state.issues` (201),
 * and every response carries plausible rate headers.
 */

import { err, type Result } from "@f0rbit/corpus";
import {
	type GitHubAppError,
	type GitHubAppProvider,
	type GitHubIssue,
	type GitHubIssuesListResult,
	type InMemoryGitHubAppState,
} from "@devpad/core/services/github/app-provider";
import { build_error } from "../../packages/core/src/services/github/app-token.js";

const GITHUB_API_ORIGIN = "https://api.github.com";
const GITHUB_LOGIN_TOKEN_PATH = "/login/oauth/access_token";

// ─── shared test control surface (both targets) ───────────────────

export type GitHubAppMethod =
	| "installation_get"
	| "installation_token_mint"
	| "installation_repos"
	| "issues_list"
	| "issue_get"
	| "issue_create"
	| "user"
	| "user_installations"
	| "org_membership"
	| "org_membership_via_installation"
	| "user_by_id"
	| "user_token_revoke"
	| "user_token_from_code";

export type GitHubAppCall = { method: GitHubAppMethod; url?: string };

/** HTTP-shaped failure spec — identical translation on both targets (see module doc). */
export type GitHubAppFailure = { status: number; message: string; retry_after?: string };

const controls: {
	calls: GitHubAppCall[];
	failure: GitHubAppFailure | undefined;
	/** Task 6.3 — a targeted failure for the token-revoke call only (the
	 * global `failure` knob would fail every App call at once). */
	revoke_failure: GitHubAppFailure | undefined;
	/** Task 6.3 — when set, `GET /repos/<repo>/issues` answers 404 (the
	 * repo-removed path). Matched against the URL's `owner/name`. */
	issues_404: string | undefined;
} = { calls: [], failure: undefined, revoke_failure: undefined, issues_404: undefined };

export const github_app_call_count = (method?: GitHubAppMethod): number =>
	method === undefined ? controls.calls.length : controls.calls.filter((call) => call.method === method).length;

export const reset_github_app_calls = (): void => {
	controls.calls.length = 0;
};

export const set_github_app_failure = (failure: GitHubAppFailure | undefined): void => {
	controls.failure = failure;
};

export const set_github_app_revoke_failure = (failure: GitHubAppFailure | undefined): void => {
	controls.revoke_failure = failure;
};

export const set_github_app_issues_404 = (repo: string | undefined): void => {
	controls.issues_404 = repo;
};

const failure_to_error = (failure: GitHubAppFailure): GitHubAppError =>
	build_error(
		failure.status,
		failure.message,
		failure.retry_after === undefined ? undefined : new Headers({ "retry-after": failure.retry_after }),
	);

const failure_response = (): Response | null => {
	const failure = controls.failure;
	if (failure === undefined) return null;
	const headers: Record<string, string> =
		failure.retry_after !== undefined ? { "retry-after": failure.retry_after } : {};
	return json({ message: failure.message }, failure.status, headers);
};

/**
 * The bun target's provider: forwards to the in-memory one but routes every
 * call through the control surface, so `github_app_call_count` /
 * `set_github_app_failure` behave exactly like their workerd HTTP-fake
 * counterparts. (The in-memory provider's own `failure` knob ignores
 * `user_token_from_code`; the wrapper applies the failure uniformly.)
 */
export const controlled_github_app_provider = (inner: GitHubAppProvider): GitHubAppProvider => {
	const wrap =
		<A extends unknown[], V>(
			method: GitHubAppMethod,
			run: (...args: A) => Promise<Result<V, GitHubAppError>>,
		): ((...args: A) => Promise<Result<V, GitHubAppError>>) =>
		async (...args: A): Promise<Result<V, GitHubAppError>> => {
			controls.calls.push({ method });
			const failure = controls.failure;
			if (failure !== undefined) return err(failure_to_error(failure));
			return run(...args);
		};
	return {
		installation_get: wrap("installation_get", inner.installation_get.bind(inner)),
		installation_repos: wrap("installation_repos", inner.installation_repos.bind(inner)),
		// The 404 switch lives HERE (the wrapper), not in the inner provider —
		// the in-memory fake has no repo-existence notion to switch off.
		issues_list: wrap(
			"issues_list",
			async (
				installation_id: string,
				input: Parameters<GitHubAppProvider["issues_list"]>[1],
			): Promise<Result<GitHubIssuesListResult, GitHubAppError>> => {
				const blocked_repo = controls.issues_404;
				if (blocked_repo !== undefined && (blocked_repo === "*" || input.repo === blocked_repo)) {
					return err({ kind: "not_found", status: 404, message: "Not Found" });
				}
				return inner.issues_list(installation_id, input);
			},
		),
		issue_get: wrap("issue_get", inner.issue_get.bind(inner)),
		issue_create: wrap("issue_create", inner.issue_create.bind(inner)),
		user: wrap("user", inner.user.bind(inner)),
		user_installations: wrap("user_installations", inner.user_installations.bind(inner)),
		org_membership: wrap("org_membership", inner.org_membership.bind(inner)),
		org_membership_via_installation: wrap(
			"org_membership_via_installation",
			inner.org_membership_via_installation.bind(inner),
		),
		user_by_id: wrap("user_by_id", inner.user_by_id.bind(inner)),
		user_token_revoke: wrap("user_token_revoke", async (token: string) => {
			const failure = controls.revoke_failure;
			if (failure !== undefined) return err(failure_to_error(failure));
			return inner.user_token_revoke(token);
		}),
		user_token_from_code: wrap("user_token_from_code", inner.user_token_from_code.bind(inner)),
	};
};

// ─── the REST fake (workerd outbound target) ──────────────────────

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

const unauthorized = (): Response => json({ message: "Bad credentials" }, 401);

/**
 * Classifies an api.github.com request into the provider method vocabulary
 * (`InMemoryCall.method` / `GitHubAppMethod`), or `null` when the fake does
 * not own the path (the caller falls through to the other fakes).
 */
const classify_app_method = (method: string, pathname: string): GitHubAppMethod | null => {
	if (pathname === "/user") return "user";
	if (/^\/user\/\d+$/.test(pathname)) return "user_by_id";
	if (pathname === "/user/installations") return "user_installations";
	if (pathname.startsWith("/user/memberships/orgs/")) return "org_membership";
	if (/^\/orgs\/[^/]+\/memberships\/[^/]+$/.test(pathname)) return "org_membership_via_installation";
	if (/^\/app\/installations\/\d+$/.test(pathname)) return "installation_get";
	if (/^\/app\/installations\/\d+\/access_tokens$/.test(pathname)) return "installation_token_mint";
	if (pathname === "/installation/repositories") return "installation_repos";
	if (/^\/repos\/[^/]+\/[^/]+\/issues\/\d+$/.test(pathname)) return method === "GET" ? "issue_get" : null;
	if (!/^\/repos\/[^/]+\/[^/]+\/issues$/.test(pathname)) return null;
	if (method === "GET") return "issues_list";
	if (method === "POST") return "issue_create";
	return null;
};

const issues_page = (
	state: InMemoryGitHubAppState,
	request: Request,
	url: URL,
	token_installation: number | null,
): Response | null => {
	const match = /^\/repos\/([^/]+)\/([^/]+)\/issues$/.exec(url.pathname);
	if (match === null || token_installation === null) return unauthorized();
	const repo = `${match[1]}/${match[2]}`;
	// Task 6.3 — the 404 switch: this repo looks gone from the installation
	// (deleted / transferred), driving the repo-removed path.
	if (controls.issues_404 !== undefined && (controls.issues_404 === "*" || controls.issues_404 === repo)) {
		return json({ message: "Not Found" }, 404);
	}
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

/** Same creation shape as the in-memory provider's `issue_create` (201, wire body). */
const issue_create = async (
	state: InMemoryGitHubAppState,
	request: Request,
	url: URL,
	token_installation: number | null,
): Promise<Response> => {
	const match = /^\/repos\/([^/]+)\/([^/]+)\/issues$/.exec(url.pathname);
	if (match === null || token_installation === null) return unauthorized();
	const repo = `${match[1]}/${match[2]}`;
	const raw: unknown = await request.json();
	const body = raw as { title?: unknown; body?: unknown; labels?: unknown };
	const title = typeof body.title === "string" ? body.title : "";
	const text = typeof body.body === "string" ? body.body : "";
	const labels = Array.isArray(body.labels) ? body.labels.filter((l): l is string => typeof l === "string") : [];
	const list = state.issues.get(repo) ?? [];
	const number = list.reduce((max, issue) => Math.max(max, issue.number), 0) + 1;
	const created: GitHubIssue = {
		id: list.reduce((max, issue) => Math.max(max, issue.id), 0) + 1,
		number,
		node_id: `fake_issue_${String(number)}`,
		title,
		body: text,
		state: "open",
		state_reason: null,
		labels,
		author_login: null,
		author_association: "none",
		comments: 0,
		html_url: `https://github.test.invalid/${repo}/issues/${String(number)}`,
		updated_at: new Date().toISOString(),
		closed_at: null,
		is_pull_request: false,
	};
	list.push(created);
	state.issues.set(repo, list);
	return json(to_wire_issue(created), 201);
};

const issue_get = (state: InMemoryGitHubAppState, url: URL, token_installation: number | null): Response | null => {
	const match = /^\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)$/.exec(url.pathname);
	if (match === null || token_installation === null) return unauthorized();
	const repo = `${match[1]}/${match[2]}`;
	const number = Number(match[3]);
	const issue = (state.issues.get(repo) ?? []).find((candidate) => candidate.number === number);
	if (issue === undefined) return json({ message: "Not Found" }, 404);
	return json(to_wire_issue(issue), 200);
};

/**
 * Answers one request if it belongs to the GitHub App surface, else `null`
 * (the caller falls through to the other fakes). Every owned request is
 * recorded into the shared control surface and honours its failure spec
 * BEFORE serving.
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
		controls.calls.push({ method: "user_token_from_code", url: url.pathname });
		const failure = failure_response();
		if (failure !== null) return failure;
		const raw: unknown = await request.json();
		const body = raw as { code?: string };
		const github_user_id = body.code !== undefined ? state.codes.get(body.code) : undefined;
		if (github_user_id === undefined)
			return json({ error: "bad_verification_code", error_description: "code unknown" }, 400);
		return json({ access_token: `ghu_${String(github_user_id)}`, token_type: "bearer" });
	}

	if (url.origin !== GITHUB_API_ORIGIN) return null;

	// L2 — `DELETE /applications/:client_id/token` authenticates with BASIC
	// (client_id:client_secret), not a bearer; handle it before the bearer
	// gate. The revoked token rides the body and is never recorded.
	if (request.method === "DELETE" && /^\/applications\/[^/]+\/token$/.test(url.pathname)) {
		controls.calls.push({ method: "user_token_revoke", url: url.pathname });
		const basic = request.headers.get("authorization") ?? "";
		if (!basic.startsWith("Basic ")) return json({ message: "Requires authentication" }, 401);
		const revoke_failure = controls.revoke_failure;
		if (revoke_failure !== undefined) {
			const headers: Record<string, string> =
				revoke_failure.retry_after !== undefined ? { "retry-after": revoke_failure.retry_after } : {};
			return json({ message: revoke_failure.message }, revoke_failure.status, headers);
		}
		const global_failure = failure_response();
		if (global_failure !== null) return global_failure;
		return new Response(null, { status: 204, headers: rate_headers() });
	}

	const bearer = bearer_of(request);
	if (bearer === null) return null;

	const method = classify_app_method(request.method, url.pathname);
	if (method === null) return null;
	// The user-token endpoints belong to this fake ONLY for `ghu_*` tokens;
	// any other bearer on `/user` is the media OAuth / media GitHub fakes'.
	const user_scoped = method === "user" || method === "user_installations" || method === "org_membership";
	if (user_scoped && !bearer.startsWith("ghu_")) return null;
	controls.calls.push({ method, url: url.pathname });
	const failure = failure_response();
	if (failure !== null) return failure;
	const token_installation = installation_id_of_token(bearer);

	switch (method) {
		case "user": {
			const user_id = user_id_of_token(bearer);
			const user = user_id === null ? undefined : state.users.find((candidate) => candidate.id === user_id);
			if (user === undefined) return json({ message: "Bad credentials" }, 401);
			return json(user);
		}
		case "user_by_id": {
			// AD-23 — `GET /users/:id` with the INSTALLATION token: the rename
			// resolver. A renamed user answers with its CURRENT login.
			const match = /^\/user\/(\d+)$/.exec(url.pathname);
			if (match === null || token_installation === null) return unauthorized();
			const user = state.users.find((candidate) => candidate.id === Number(match[1]));
			if (user === undefined) return json({ message: "Not Found" }, 404);
			return json(user);
		}
		case "user_installations": {
			const user_id = user_id_of_token(bearer);
			if (user_id === null) return unauthorized();
			const ids = state.installations_by_user.get(user_id) ?? [];
			return json({
				total_count: ids.length,
				installations: ids.flatMap((id) => {
					const installation = state.installations.get(id);
					return installation !== undefined ? [installation] : [];
				}),
			});
		}
		case "org_membership": {
			const user_id = user_id_of_token(bearer);
			const org = decodeURIComponent(url.pathname.replace(/^\/user\/memberships\/orgs\//, ""));
			const role = user_id === null ? undefined : state.org_roles.get(org)?.get(user_id);
			if (role === undefined) return json({ message: "Not Found" }, 404);
			const membership_state = state.org_membership_states.get(org)?.get(user_id) ?? "active";
			return json({ role, state: membership_state, organization: { login: org } });
		}
		case "org_membership_via_installation": {
			// AD-23 — `GET /orgs/:org/memberships/:login` with the INSTALLATION
			// token: resolves the login to a github user id, then reads the
			// role/state. An unknown login is a 404 (the rename signal).
			const match = /^\/orgs\/([^/]+)\/memberships\/([^/]+)$/.exec(url.pathname);
			if (match === null || token_installation === null) return unauthorized();
			const org = decodeURIComponent(match[1]);
			const login = decodeURIComponent(match[2]);
			const user = state.users.find((candidate) => candidate.login === login);
			const role = user === undefined ? undefined : state.org_roles.get(org)?.get(user.id);
			if (user === undefined || role === undefined) return json({ message: "Not Found" }, 404);
			const membership_state = state.org_membership_states.get(org)?.get(user.id) ?? "active";
			return json({ role, state: membership_state, organization: { login: org } });
		}
		case "installation_get": {
			const installation_match = /^\/app\/installations\/(\d+)$/.exec(url.pathname);
			if (installation_match === null) return null;
			const installation_id = Number(installation_match[1]);
			const installation = state.installations.get(installation_id);
			if (installation === undefined) return json({ message: "Not Found" }, 404);
			return json(installation);
		}
		case "installation_token_mint": {
			const mint_match = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(url.pathname);
			if (mint_match === null) return null;
			const installation_id = Number(mint_match[1]);
			const installation = state.installations.get(installation_id);
			if (installation === undefined) return json({ message: "Not Found" }, 404);
			installation_token_seq += 1;
			return json({
				token: `gho_${String(installation_id)}_${String(installation_token_seq)}`,
				expires_at: new Date(Date.now() + 3600_000).toISOString(),
				permissions: installation.permissions,
			});
		}
		case "installation_repos": {
			if (token_installation === null) return unauthorized();
			const repositories = state.repos.get(token_installation) ?? [];
			return json({ total_count: repositories.length, repositories });
		}
		case "issues_list":
			return issues_page(state, request, url, token_installation);
		case "issue_get":
			return issue_get(state, url, token_installation);
		case "issue_create":
			return issue_create(state, request, url, token_installation);
		case "user_token_revoke":
		case "user_token_from_code":
			// Handled in the dedicated branches above — unreachable here.
			return null;
	}
};
