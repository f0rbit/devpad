/**
 * GitHubAppProvider — the ONE seam between devpad and GitHub's REST API for
 * the issue mirror (devpad-inbox task 1.2, AD-2/AD-9). Two implementations:
 * the HTTP one (installation tokens minted by `./app-token`, every response
 * Zod-parsed) and an in-memory one (per-installation rate pools, ETags,
 * call counters, fake users/orgs) so claim/fairness tests never touch the
 * network.
 *
 * Rate accounting: every installation-authed call reports `x-ratelimit-*`
 * through the `on_rate` callback (AD-9 — one pool per installation,
 * recorded on the installation row).
 */

import { err, ok, pipe, type Result } from "@f0rbit/corpus";
import { z } from "zod";
import {
	build_error,
	create_app_token_source,
	first_zod_message,
	GITHUB_API_URL,
	parse_response_json,
	response_message,
	to_github_app_error,
	type AppTokenCredentials,
	type AppTokenSource,
	type Clock,
	type GitHubAppError,
} from "./app-token";

export { GITHUB_API_URL };
export type { AppTokenCredentials, AppTokenSource, Clock, GitHubAppError };
// Module-scope installation-token cache controls (task 6.3, L5) — re-exported
// here because the eslint app-token rule restricts direct imports to this
// module and its tests.
export { evict_installation_token, reset_installation_token_cache } from "./app-token.js";

// ---------------------------------------------------------------------------
// Wire schemas (Zod-parse every GitHub response)
// ---------------------------------------------------------------------------

export type GitHubRate = {
	remaining: number; // −1 = header absent
	limit: number; // −1 = header absent
	reset: number; // epoch seconds, 0 = header absent
};

export type OnRate = (installation_id: string, rate: GitHubRate) => void;

const labels_schema = z
	.array(z.union([z.string(), z.object({ name: z.string() })]))
	.transform((labels) => labels.map((label) => (typeof label === "string" ? label : label.name)));

/**
 * GitHub issue body. PRs appear in issue lists with a `pull_request` key —
 * kept (not dropped) and surfaced as `is_pull_request`; callers drop them.
 * Labels arrive as strings or `{ name }` objects depending on the
 * endpoint's expansion; both normalise to names.
 */
export const github_issue_schema = z
	.object({
		id: z.number(),
		number: z.number(),
		node_id: z.string(),
		title: z.string(),
		body: z.string().nullable(),
		state: z.enum(["open", "closed"]),
		state_reason: z.string().nullable(),
		labels: labels_schema,
		user: z.object({ login: z.string() }).nullable(),
		author_association: z.string(),
		comments: z.number(),
		html_url: z.string(),
		updated_at: z.string(),
		closed_at: z.string().nullable(),
		pull_request: z.object({ url: z.string() }).optional(),
	})
	.transform(({ pull_request, user, ...rest }) => ({
		...rest,
		author_login: user?.login ?? null,
		is_pull_request: pull_request !== undefined,
	}));

export type GitHubIssue = z.infer<typeof github_issue_schema>;

export const installation_repos_response_schema = z.object({
	total_count: z.number(),
	repositories: z.array(
		z.object({
			id: z.number(),
			full_name: z.string(),
			archived: z.boolean(),
			// AD-22 — `unknown` until a payload reports it (the fake's seeded
			// repos omit it); `null` means unknown and is treated as private.
			private: z.boolean().nullable().optional(),
		}),
	),
});

export type GitHubAppRepo = z.infer<typeof installation_repos_response_schema>["repositories"][number];

const installation_schema = z
	.object({
		id: z.number(),
		account: z.object({ id: z.number(), login: z.string(), type: z.string() }).nullable(),
		repository_selection: z.string(),
		permissions: z.record(z.string(), z.string()).optional(),
		suspended_at: z.string().nullable(),
	})
	.transform(({ permissions, ...rest }) => ({ ...rest, permissions: permissions ?? {} }));

export type GitHubAppInstallation = z.infer<typeof installation_schema>;

const user_schema = z.object({ id: z.number(), login: z.string() });
export type GitHubAppUser = z.infer<typeof user_schema>;

const org_membership_schema = z
	.object({
		role: z.string(),
		state: z.string(),
		organization: z.object({ login: z.string() }),
	})
	.transform(({ organization, ...rest }) => ({ org: organization.login, ...rest }));

export type GitHubOrgMembership = z.infer<typeof org_membership_schema>;

// ---------------------------------------------------------------------------
// Inputs (validated at the route boundary by task 1.5 before reaching the
// provider; the provider trusts these types)
// ---------------------------------------------------------------------------

export const github_issues_repo_pattern = /^(?!\.+\/)[A-Za-z0-9_.-]+\/(?!\.+$)[A-Za-z0-9_.-]+$/;

export const github_issue_create_input_schema = z
	.object({
		repo: z.string().regex(github_issues_repo_pattern),
		title: z.string().min(1).max(1000),
		body: z.string().max(65536),
		labels: z.array(z.string().min(1).max(100)).max(50).optional(),
	})
	.strict();

export const github_issues_list_input_schema = z
	.object({
		repo: z.string().regex(github_issues_repo_pattern),
		state: z.enum(["open", "closed", "all"]),
		since: z.string().datetime().optional(),
		etag: z.string().min(1).max(512).optional(),
		page: z.number().int().min(1).max(10000).optional(),
	})
	.strict();

export const github_issue_get_input_schema = z
	.object({
		repo: z.string().regex(github_issues_repo_pattern),
		number: z.number().int().min(1).max(2147483647),
	})
	.strict();

export type GitHubIssuesListQuery = {
	repo: string; // "owner/name"
	state: "open" | "closed" | "all";
	since?: string; // ISO timestamp — only issues updated at or after this
	etag?: string; // previous response's ETag → If-None-Match (304 costs no quota)
	page?: number;
};

export type GitHubIssueCreateInput = {
	repo: string; // "owner/name"
	title: string;
	body: string;
	labels?: string[];
};

export type GitHubIssueGetInput = {
	repo: string;
	number: number;
};

export type GitHubIssuesListResult =
	| { not_modified: true }
	| { issues: GitHubIssue[]; etag: string | null; next_page: number | null };

// ---------------------------------------------------------------------------
// Provider interface
// ---------------------------------------------------------------------------

export type GitHubAppProvider = {
	/** App-JWT authed — used by the install claim to read account/type. */
	installation_get(installation_id: string): Promise<Result<GitHubAppInstallation, GitHubAppError>>;
	/** Installation-token authed — the repo seed for `github_repo_sync`. */
	installation_repos(installation_id: string): Promise<Result<GitHubAppRepo[], GitHubAppError>>;
	/** ETag'd list; PRs are marked (`is_pull_request`), never silently mixed in. */
	issues_list(
		installation_id: string,
		input: GitHubIssuesListQuery,
	): Promise<Result<GitHubIssuesListResult, GitHubAppError>>;
	issue_get(installation_id: string, input: GitHubIssueGetInput): Promise<Result<GitHubIssue, GitHubAppError>>;
	/** NEVER retried — a 5xx/timeout may have landed the issue upstream and a
	 * retry would duplicate it; recovery is the caller's decision. */
	issue_create(installation_id: string, input: GitHubIssueCreateInput): Promise<Result<GitHubIssue, GitHubAppError>>;
	/** User-to-server token (AD-3) — `GET /user`. */
	user(token: string): Promise<Result<GitHubAppUser, GitHubAppError>>;
	/** User-to-server token — `GET /user/installations`. */
	user_installations(token: string): Promise<Result<GitHubAppInstallation[], GitHubAppError>>;
	/** User-to-server token — `GET /user/memberships/orgs/:login`. */
	org_membership(token: string, org: string): Promise<Result<GitHubOrgMembership, GitHubAppError>>;
	/** AD-23 — INSTALLATION-token re-check, `GET /orgs/:org/memberships/:login`
	 * (Org Members R; no user token ever). `state` is `active` or `pending`
	 * — pending is NOT admin. */
	org_membership_via_installation(
		installation_id: string,
		org: string,
		login: string,
	): Promise<Result<GitHubOrgMembership, GitHubAppError>>;
	/** AD-23 — INSTALLATION-token `GET /users/:id`, resolving a claimant's
	 * login RENAME by the numeric GitHub id before any unclaim decision. */
	user_by_id(installation_id: string, github_id: number): Promise<Result<GitHubAppUser, GitHubAppError>>;
	/** AD-23/L2 — `DELETE /applications/:client_id/token` (basic auth),
	 * revoking the claim's user-to-server token. Best effort by contract:
	 * a failure is logged by the caller and never fails the claim. */
	user_token_revoke(token: string): Promise<Result<void, GitHubAppError>>;
	/** OAuth `code` → user-to-server token (AD-3). The token exists only in
	 * the caller's memory for the verification calls — never cached,
	 * persisted or logged by the provider. */
	user_token_from_code(code: string): Promise<Result<string, GitHubAppError>>;
};

// ---------------------------------------------------------------------------
// HTTP implementation
// ---------------------------------------------------------------------------

export type GitHubAppProviderDeps = {
	credentials: AppTokenCredentials;
	/** AD-9 — every installation-authed call reports its rate headers here. */
	on_rate?: OnRate;
	clock?: Clock;
	fetch_impl?: typeof fetch;
};

const ISSUES_PAGE_SIZE = 100;
const INSTALLATION_REPOS_MAX_PAGES = 10;
const USER_INSTALLATIONS_MAX_PAGES = 10;

const github_headers = (token: string): Record<string, string> => ({
	authorization: `Bearer ${token}`,
	accept: "application/vnd.github+json",
	"x-github-api-version": "2022-11-28",
	"user-agent": "devpad",
});

const header_number = (headers: Headers, name: string): number => {
	const raw = headers.get(name);
	const parsed = raw !== null ? Number(raw) : Number.NaN;
	return Number.isNaN(parsed) ? -1 : parsed;
};

const rate_from_headers = (headers: Headers): GitHubRate => ({
	remaining: header_number(headers, "x-ratelimit-remaining"),
	limit: header_number(headers, "x-ratelimit-limit"),
	reset: header_number(headers, "x-ratelimit-reset"),
});

/** `<https://…?page=2>; rel="next"` → 2. */
const next_page_number = (link: string | null): number | null => {
	if (link === null) return null;
	const match = /<[^>]*[?&]page=(\d+)[^>]*>;\s*rel="next"/.exec(link);
	return match !== null ? Number(match[1]) : null;
};

const issues_list_url = (input: GitHubIssuesListQuery): string => {
	const params = new URLSearchParams({ state: input.state, per_page: String(ISSUES_PAGE_SIZE) });
	if (input.since !== undefined) params.set("since", input.since);
	if (input.page !== undefined) params.set("page", String(input.page));
	return `${GITHUB_API_URL}/repos/${input.repo}/issues?${params.toString()}`;
};

const list_headers = (token: string, etag: string | undefined): Record<string, string> => {
	const headers = github_headers(token);
	if (etag !== undefined) headers["if-none-match"] = etag;
	return headers;
};

const parse_issues_list_response = async (
	response: Response,
): Promise<Result<GitHubIssuesListResult, GitHubAppError>> => {
	// 304 has no body — checked before any `.json()`.
	if (response.status === 304) return ok({ not_modified: true });

	const body = await parse_response_json(response);
	if (!response.ok) {
		const message = body.ok ? response_message(body.value, response.statusText) : response.statusText;
		return err(build_error(response.status, message, response.headers));
	}
	if (!body.ok) return body;

	const parsed = z.array(github_issue_schema).safeParse(body.value);
	if (!parsed.success)
		return err({
			kind: "decode",
			message: `GitHub issues list failed validation: ${first_zod_message(parsed.error)}`,
		});
	return ok({
		issues: parsed.data,
		etag: response.headers.get("etag"),
		next_page: next_page_number(response.headers.get("link")),
	});
};

const parse_issue_response = async (response: Response): Promise<Result<GitHubIssue, GitHubAppError>> => {
	const body = await parse_response_json(response);
	if (!response.ok) {
		const message = body.ok ? response_message(body.value, response.statusText) : response.statusText;
		return err(build_error(response.status, message, response.headers));
	}
	if (!body.ok) return body;

	const parsed = github_issue_schema.safeParse(body.value);
	if (!parsed.success)
		return err({
			kind: "decode",
			message: `GitHub issue response failed validation: ${first_zod_message(parsed.error)}`,
		});
	return ok(parsed.data);
};

const parse_installation_response = async (
	response: Response,
): Promise<Result<GitHubAppInstallation, GitHubAppError>> => {
	const body = await parse_response_json(response);
	if (!response.ok) {
		const message = body.ok ? response_message(body.value, response.statusText) : response.statusText;
		return err(build_error(response.status, message, response.headers));
	}
	if (!body.ok) return body;

	const parsed = installation_schema.safeParse(body.value);
	if (!parsed.success)
		return err({
			kind: "decode",
			message: `GitHub installation response failed validation: ${first_zod_message(parsed.error)}`,
		});
	return ok(parsed.data);
};

const parse_user_response = async (response: Response): Promise<Result<GitHubAppUser, GitHubAppError>> => {
	const body = await parse_response_json(response);
	if (!response.ok) {
		const message = body.ok ? response_message(body.value, response.statusText) : response.statusText;
		return err(build_error(response.status, message, response.headers));
	}
	if (!body.ok) return body;

	const parsed = user_schema.safeParse(body.value);
	if (!parsed.success)
		return err({
			kind: "decode",
			message: `GitHub user response failed validation: ${first_zod_message(parsed.error)}`,
		});
	return ok(parsed.data);
};

const parse_org_membership_response = async (
	response: Response,
): Promise<Result<GitHubOrgMembership, GitHubAppError>> => {
	const body = await parse_response_json(response);
	if (!response.ok) {
		const message = body.ok ? response_message(body.value, response.statusText) : response.statusText;
		return err(build_error(response.status, message, response.headers));
	}
	if (!body.ok) return body;

	const parsed = org_membership_schema.safeParse(body.value);
	if (!parsed.success)
		return err({
			kind: "decode",
			message: `GitHub org-membership response failed validation: ${first_zod_message(parsed.error)}`,
		});
	return ok(parsed.data);
};

const parse_revoke_response = async (response: Response): Promise<Result<void, GitHubAppError>> => {
	if (!response.ok) {
		const body = await parse_response_json(response);
		const message = body.ok ? response_message(body.value, response.statusText) : response.statusText;
		return err(build_error(response.status, message, response.headers));
	}
	return ok(undefined);
};

/**
 * Production implementation over real `fetch`. `not_configured` when the
 * App credentials are missing — routes answer 501
 * `github_app_not_configured` instead of half-calling GitHub.
 */
export const http_github_app_provider = (deps: GitHubAppProviderDeps): GitHubAppProvider => {
	const fetch_impl = deps.fetch_impl ?? globalThis.fetch;
	const clock: Clock = deps.clock ?? (() => Date.now());
	const on_rate = deps.on_rate;
	const source: AppTokenSource = create_app_token_source(deps.credentials, { clock, fetch_impl });

	const credentials_ok = (): Result<null, GitHubAppError> =>
		deps.credentials.app_id.length === 0 || deps.credentials.private_key.length === 0
			? err({ kind: "not_configured", message: "GITHUB_APP_ID/GITHUB_APP_PRIVATE_KEY are not configured" })
			: ok(null);

	// Token-minting errors flatten into the provider's union at this boundary.
	const jwt_ok = async (): Promise<Result<string, GitHubAppError>> => {
		const jwt = await source.jwt();
		return jwt.ok ? ok(jwt.value) : err(to_github_app_error(jwt.error));
	};

	const installation_token_ok = async (installation_id: string): Promise<Result<string, GitHubAppError>> => {
		const token = await source.installation_token(installation_id);
		return token.ok ? ok(token.value) : err(to_github_app_error(token.error));
	};

	const call = async <T>(
		url: string,
		init: RequestInit,
		installation_id: string | null,
		parse: (response: Response) => Promise<Result<T, GitHubAppError>>,
	): Promise<Result<T, GitHubAppError>> => {
		const fetched = await pipe
			.try(
				() => fetch_impl(url, init),
				(cause): GitHubAppError => ({
					kind: "network",
					message: cause instanceof Error ? cause.message : String(cause),
				}),
			)
			.result();
		if (!fetched.ok) return err(fetched.error);
		// Rate headers ride every response, success AND failure — report before
		// the parse branch so a 403 rate-limit response still updates the pool.
		if (installation_id !== null && on_rate !== undefined) {
			on_rate(installation_id, rate_from_headers(fetched.value.headers));
		}
		return parse(fetched.value);
	};

	const fetch_all_pages = async <T>(
		first_url: string,
		token: string,
		max_pages: number,
		parse_page: (response: Response) => Promise<Result<T[], GitHubAppError>>,
	): Promise<Result<T[], GitHubAppError>> => {
		const collected: T[] = [];
		let next: string | null = first_url;
		let pages = 0;
		while (next !== null && pages < max_pages) {
			const page_url = next;
			next = null;
			const page = await call(page_url, { method: "GET", headers: github_headers(token) }, null, parse_page);
			if (!page.ok) return page;
			collected.push(...page.value);
			pages += 1;
		}
		return ok(collected);
	};

	const parse_repos_page = async (response: Response): Promise<Result<GitHubAppRepo[], GitHubAppError>> => {
		const body = await parse_response_json(response);
		if (!response.ok) {
			const message = body.ok ? response_message(body.value, response.statusText) : response.statusText;
			return err(build_error(response.status, message, response.headers));
		}
		if (!body.ok) return body;

		const parsed = installation_repos_response_schema.safeParse(body.value);
		if (!parsed.success)
			return err({
				kind: "decode",
				message: `GitHub installation-repos response failed validation: ${first_zod_message(parsed.error)}`,
			});
		return ok(parsed.data.repositories);
	};

	const parse_user_installations_page = async (
		response: Response,
	): Promise<Result<GitHubAppInstallation[], GitHubAppError>> => {
		const body = await parse_response_json(response);
		if (!response.ok) {
			const message = body.ok ? response_message(body.value, response.statusText) : response.statusText;
			return err(build_error(response.status, message, response.headers));
		}
		if (!body.ok) return body;

		const parsed = z.object({ installations: z.array(installation_schema) }).safeParse(body.value);
		if (!parsed.success)
			return err({
				kind: "decode",
				message: `GitHub user-installations response failed validation: ${first_zod_message(parsed.error)}`,
			});
		return ok(parsed.data.installations);
	};

	const basic_auth_header = (): string | null => {
		if (deps.credentials.client_id.length === 0 || deps.credentials.client_secret.length === 0) return null;
		return `Basic ${btoa(`${deps.credentials.client_id}:${deps.credentials.client_secret}`)}`;
	};

	return {
		installation_get: async (installation_id): Promise<Result<GitHubAppInstallation, GitHubAppError>> => {
			const creds = credentials_ok();
			if (!creds.ok) return creds;
			const jwt = await jwt_ok();
			if (!jwt.ok) return jwt;
			// L6 — an App-JWT call has NO installation rate pool: report under
			// `null`, never under the installation id.
			return call(
				`${GITHUB_API_URL}/app/installations/${installation_id}`,
				{ method: "GET", headers: github_headers(jwt.value) },
				null,
				parse_installation_response,
			);
		},

		installation_repos: async (installation_id): Promise<Result<GitHubAppRepo[], GitHubAppError>> => {
			const creds = credentials_ok();
			if (!creds.ok) return creds;
			const token = await installation_token_ok(installation_id);
			if (!token.ok) return token;
			return fetch_all_pages(
				`${GITHUB_API_URL}/installation/repositories?per_page=${String(ISSUES_PAGE_SIZE)}`,
				token.value,
				INSTALLATION_REPOS_MAX_PAGES,
				parse_repos_page,
			);
		},

		issues_list: async (installation_id, input): Promise<Result<GitHubIssuesListResult, GitHubAppError>> => {
			const creds = credentials_ok();
			if (!creds.ok) return creds;
			const token = await installation_token_ok(installation_id);
			if (!token.ok) return token;
			return call(
				issues_list_url(input),
				{ method: "GET", headers: list_headers(token.value, input.etag) },
				installation_id,
				parse_issues_list_response,
			);
		},

		// Never retried — see the interface comment.
		issue_create: async (installation_id, input): Promise<Result<GitHubIssue, GitHubAppError>> => {
			const creds = credentials_ok();
			if (!creds.ok) return creds;
			const token = await installation_token_ok(installation_id);
			if (!token.ok) return token;
			return call(
				`${GITHUB_API_URL}/repos/${input.repo}/issues`,
				{
					method: "POST",
					headers: { ...github_headers(token.value), "content-type": "application/json" },
					body: JSON.stringify({
						title: input.title,
						body: input.body,
						...(input.labels !== undefined ? { labels: input.labels } : {}),
					}),
				},
				installation_id,
				parse_issue_response,
			);
		},

		issue_get: async (installation_id, input): Promise<Result<GitHubIssue, GitHubAppError>> => {
			const creds = credentials_ok();
			if (!creds.ok) return creds;
			const token = await installation_token_ok(installation_id);
			if (!token.ok) return token;
			return call(
				`${GITHUB_API_URL}/repos/${input.repo}/issues/${String(input.number)}`,
				{ method: "GET", headers: github_headers(token.value) },
				installation_id,
				parse_issue_response,
			);
		},

		user: (token) =>
			call(`${GITHUB_API_URL}/user`, { method: "GET", headers: github_headers(token) }, null, parse_user_response),

		user_installations: (token) =>
			fetch_all_pages(
				`${GITHUB_API_URL}/user/installations?per_page=${String(ISSUES_PAGE_SIZE)}`,
				token,
				USER_INSTALLATIONS_MAX_PAGES,
				parse_user_installations_page,
			),

		org_membership: (token, org) =>
			call(
				`${GITHUB_API_URL}/user/memberships/orgs/${org}`,
				{ method: "GET", headers: github_headers(token) },
				null,
				parse_org_membership_response,
			),

		// AD-23 — the re-check uses the INSTALLATION token (Org Members R),
		// so its rate lands in the installation's own pool.
		org_membership_via_installation: async (installation_id, org, login) => {
			const creds = credentials_ok();
			if (!creds.ok) return creds;
			const token = await installation_token_ok(installation_id);
			if (!token.ok) return token;
			return call(
				`${GITHUB_API_URL}/orgs/${org}/memberships/${encodeURIComponent(login)}`,
				{ method: "GET", headers: github_headers(token.value) },
				installation_id,
				parse_org_membership_response,
			);
		},

		user_by_id: async (installation_id, github_id) => {
			const creds = credentials_ok();
			if (!creds.ok) return creds;
			const token = await installation_token_ok(installation_id);
			if (!token.ok) return token;
			return call(
				`${GITHUB_API_URL}/user/${String(github_id)}`,
				{ method: "GET", headers: github_headers(token.value) },
				installation_id,
				parse_user_response,
			);
		},

		// L2 — basic auth, no installation token, no rate pool. The token
		// rides the body only; it is never logged.
		user_token_revoke: async (token) => {
			const creds = credentials_ok();
			if (!creds.ok) return creds;
			const basic = basic_auth_header();
			if (basic === null)
				return err({ kind: "not_configured", message: "GITHUB_APP_CLIENT_ID/SECRET are not configured" });
			return call(
				`${GITHUB_API_URL}/applications/${deps.credentials.client_id}/token`,
				{
					method: "DELETE",
					headers: {
						authorization: basic,
						accept: "application/vnd.github+json",
						"content-type": "application/json",
						"user-agent": "devpad",
					},
					body: JSON.stringify({ access_token: token }),
				},
				null,
				parse_revoke_response,
			);
		},

		// The exchange never caches — one token per code, used and dropped.
		user_token_from_code: async (code): Promise<Result<string, GitHubAppError>> => {
			const minted = await source.user_token_from_code(code);
			return minted.ok ? ok(minted.value) : err(to_github_app_error(minted.error));
		},
	};
};

// ---------------------------------------------------------------------------
// In-memory implementation (task 1.5/1.6 tests — claim + fairness never hit
// the network)
// ---------------------------------------------------------------------------

export type InMemoryGitHubAppState = {
	/** `ghu_<id>` tokens resolve against these; anything else is 401. */
	users: GitHubAppUser[];
	/** GitHub user id → installation ids visible via `GET /user/installations`. */
	installations_by_user: Map<number, number[]>;
	installations: Map<number, GitHubAppInstallation>;
	/** installation id → the repo list `GET /installation/repositories` returns. */
	repos: Map<number, GitHubAppRepo[]>;
	/** "owner/name" → the issue list `GET /repos/:r/issues` returns. */
	issues: Map<string, GitHubIssue[]>;
	/** (org, github user id) → membership role, for `GET /user/memberships/orgs/:login`. */
	org_roles: Map<string, Map<number, string>>;
	/** Task 6.3 — (org, github user id) → membership STATE (`active` |
	 * `pending`); a missing entry is `active`. A pending admin invite is
	 * rejected at claim time and treated as admin-lost by the re-check. */
	org_membership_states: Map<string, Map<number, string>>;
	/** One rate pool per installation (AD-9), decremented per quota-costing call. */
	rate: Map<number, GitHubRate>;
	/** OAuth `code` → github user id, for `user_token_from_code`. */
	codes: Map<string, number>;
};

export const next_rate_reset = (clock: Clock, seconds = 3600): number => Math.floor(clock() / 1000) + seconds;

export const in_memory_state = (): InMemoryGitHubAppState => ({
	users: [],
	installations_by_user: new Map(),
	installations: new Map(),
	repos: new Map(),
	issues: new Map(),
	org_roles: new Map(),
	org_membership_states: new Map(),
	rate: new Map(),
	codes: new Map(),
});

const rate_pool_for = (state: InMemoryGitHubAppState, installation_id: number, clock: Clock): GitHubRate => {
	const existing = state.rate.get(installation_id);
	if (existing !== undefined) return existing;
	const fresh: GitHubRate = { remaining: 5000, limit: 5000, reset: next_rate_reset(clock) };
	state.rate.set(installation_id, fresh);
	return fresh;
};

/** Deterministic ETag for an issue list — changes whenever the list does. */
const etag_for = (issues: GitHubIssue[]): string => `"${String(issues.length)}-${issues.map((i) => i.id).join(",")}"`;

export type InMemoryCall = {
	method: string;
	installation_id: number | null;
	url: string;
	/** `issues_list` only — the query's `etag`/`page`, so tests can assert per-page caching. */
	etag?: string;
	page?: number;
};

/**
 * In-memory `GitHubAppProvider` for tests. Quota semantics mirror GitHub's:
 * a 304 costs nothing, every other installation call consumes one request
 * from THAT installation's pool and reports it through `on_rate`. Users,
 * orgs and memberships are seeded directly on `state`.
 */
export class InMemoryGitHubAppProvider implements GitHubAppProvider {
	state: InMemoryGitHubAppState;
	calls: InMemoryCall[] = [];
	/** Test knob — when set, every call fails with this error. */
	failure?: GitHubAppError;
	private readonly clock: Clock;
	private readonly on_rate: OnRate | undefined;

	constructor(options: { state?: InMemoryGitHubAppState; clock?: Clock; on_rate?: OnRate } = {}) {
		this.clock = options.clock ?? (() => Date.now());
		this.state = options.state ?? in_memory_state();
		this.on_rate = options.on_rate;
	}

	count(method?: string): number {
		return method === undefined ? this.calls.length : this.calls.filter((c) => c.method === method).length;
	}

	private record(
		method: string,
		installation_id: number | null,
		url: string,
		extras: Partial<InMemoryCall> = {},
	): void {
		this.calls.push({ method, installation_id, url, ...extras });
	}

	private report_rate(installation_id: number | null): void {
		if (installation_id === null || this.on_rate === undefined) return;
		const pool = rate_pool_for(this.state, installation_id, this.clock);
		this.on_rate(String(installation_id), pool);
	}

	private consume_quota(installation_id: number | null): void {
		if (installation_id === null) return;
		const pool = rate_pool_for(this.state, installation_id, this.clock);
		pool.remaining = Math.max(0, pool.remaining - 1);
		this.report_rate(installation_id);
	}

	private guard<T>(): Result<T, GitHubAppError> | null {
		return this.failure !== undefined ? err(this.failure) : null;
	}

	private user_for_token(token: string): Result<GitHubAppUser, GitHubAppError> {
		const id = Number(token.replace(/^ghu_/, ""));
		const user = this.state.users.find((u) => u.id === id);
		if (token.startsWith("ghu_") && Number.isInteger(id) && user !== undefined) return ok(user);
		return err({ kind: "unauthorized", status: 401, message: "Bad credentials" });
	}

	private issues_for(repo: string): GitHubIssue[] {
		return this.state.issues.get(repo) ?? [];
	}

	async installation_get(installation_id: string): Promise<Result<GitHubAppInstallation, GitHubAppError>> {
		this.record("installation_get", Number(installation_id), `/app/installations/${installation_id}`);
		const guarded = this.guard<GitHubAppInstallation>();
		if (guarded !== null) return guarded;
		if (!/^\d+$/.test(installation_id)) return err({ kind: "not_found", status: 404, message: "Not Found" });
		const installation = this.state.installations.get(Number(installation_id));
		if (installation === undefined) return err({ kind: "not_found", status: 404, message: "Not Found" });
		// L6 — App-JWT call: no installation rate pool, no rate report.
		return ok(installation);
	}

	async installation_repos(installation_id: string): Promise<Result<GitHubAppRepo[], GitHubAppError>> {
		this.record("installation_repos", Number(installation_id), `/installation/repositories`);
		const guarded = this.guard<GitHubAppRepo[]>();
		if (guarded !== null) return guarded;
		if (!/^\d+$/.test(installation_id)) return err({ kind: "not_found", status: 404, message: "Not Found" });
		if (!this.state.installations.has(Number(installation_id)))
			return err({ kind: "not_found", status: 404, message: "Not Found" });
		this.consume_quota(Number(installation_id));
		return ok(this.state.repos.get(Number(installation_id)) ?? []);
	}

	async issues_list(
		installation_id: string,
		input: GitHubIssuesListQuery,
	): Promise<Result<GitHubIssuesListResult, GitHubAppError>> {
		this.record("issues_list", Number(installation_id), `/repos/${input.repo}/issues`, {
			...(input.etag !== undefined ? { etag: input.etag } : {}),
			page: input.page ?? 1,
		});
		const guarded = this.guard<GitHubIssuesListResult>();
		if (guarded !== null) return guarded;
		if (!/^\d+$/.test(installation_id)) return err({ kind: "not_found", status: 404, message: "Not Found" });

		const all = this.issues_for(input.repo);
		const current_etag = etag_for(all);
		// A 304 costs no quota, exactly like GitHub.
		if (input.etag !== undefined && input.etag === current_etag) {
			this.report_rate(Number(installation_id));
			return ok({ not_modified: true });
		}

		const since_ms = input.since !== undefined ? Date.parse(input.since) : Number.NaN;
		const filtered = all.filter((issue) => {
			if (input.state !== "all" && issue.state !== input.state) return false;
			if (!Number.isNaN(since_ms) && Date.parse(issue.updated_at) < since_ms) return false;
			return true;
		});

		const page = input.page ?? 1;
		const start = (page - 1) * ISSUES_PAGE_SIZE;
		const page_issues = filtered.slice(start, start + ISSUES_PAGE_SIZE);
		const next_page = start + ISSUES_PAGE_SIZE < filtered.length ? page + 1 : null;

		this.consume_quota(Number(installation_id));
		return ok({ issues: page_issues, etag: current_etag, next_page });
	}

	async issue_get(installation_id: string, input: GitHubIssueGetInput): Promise<Result<GitHubIssue, GitHubAppError>> {
		this.record("issue_get", Number(installation_id), `/repos/${input.repo}/issues/${String(input.number)}`);
		const guarded = this.guard<GitHubIssue>();
		if (guarded !== null) return guarded;
		const issue = this.issues_for(input.repo).find((i) => i.number === input.number);
		if (issue === undefined) return err({ kind: "not_found", status: 404, message: "Not Found" });
		this.consume_quota(Number(installation_id));
		return ok(issue);
	}

	async issue_create(
		installation_id: string,
		input: GitHubIssueCreateInput,
	): Promise<Result<GitHubIssue, GitHubAppError>> {
		this.record("issue_create", Number(installation_id), `/repos/${input.repo}/issues`);
		const guarded = this.guard<GitHubIssue>();
		if (guarded !== null) return guarded;

		const list = this.issues_for(input.repo);
		const number = list.reduce((max, i) => Math.max(max, i.number), 0) + 1;
		const created: GitHubIssue = {
			id: list.reduce((max, i) => Math.max(max, i.id), 0) + 1,
			number,
			node_id: `fake_issue_${String(number)}`,
			title: input.title,
			body: input.body,
			state: "open",
			state_reason: null,
			labels: input.labels ?? [],
			author_login: null,
			author_association: "none",
			comments: 0,
			html_url: `https://github.test.invalid/${input.repo}/issues/${String(number)}`,
			updated_at: new Date(this.clock()).toISOString(),
			closed_at: null,
			is_pull_request: false,
		};
		list.push(created);
		if (!this.state.issues.has(input.repo)) this.state.issues.set(input.repo, list);

		this.consume_quota(Number(installation_id));
		return ok(created);
	}

	async user(token: string): Promise<Result<GitHubAppUser, GitHubAppError>> {
		this.record("user", null, "/user");
		const guarded = this.guard<GitHubAppUser>();
		if (guarded !== null) return guarded;
		return this.user_for_token(token);
	}

	async user_installations(token: string): Promise<Result<GitHubAppInstallation[], GitHubAppError>> {
		this.record("user_installations", null, "/user/installations");
		const guarded = this.guard<GitHubAppInstallation[]>();
		if (guarded !== null) return guarded;
		const user = this.user_for_token(token);
		if (!user.ok) return user;
		const ids = this.state.installations_by_user.get(user.value.id) ?? [];
		const installations = ids.flatMap((id) => {
			const installation = this.state.installations.get(id);
			return installation !== undefined ? [installation] : [];
		});
		return ok(installations);
	}

	async org_membership(token: string, org: string): Promise<Result<GitHubOrgMembership, GitHubAppError>> {
		this.record("org_membership", null, `/user/memberships/orgs/${org}`);
		const guarded = this.guard<GitHubOrgMembership>();
		if (guarded !== null) return guarded;
		const user = this.user_for_token(token);
		if (!user.ok) return user;
		const role = this.state.org_roles.get(org)?.get(user.value.id);
		if (role === undefined) return err({ kind: "not_found", status: 404, message: "Not Found" });
		return ok({ org, role, state: this.membership_state(org, user.value.id) });
	}

	/** Task 6.3 — programmable membership STATE (`active` | `pending`); a missing entry is `active`. */
	private membership_state(org: string, github_id: number): string {
		return this.state.org_membership_states.get(org)?.get(github_id) ?? "active";
	}

	private user_by_login(login: string): GitHubAppUser | undefined {
		return this.state.users.find((candidate) => candidate.login === login);
	}

	async org_membership_via_installation(
		installation_id: string,
		org: string,
		login: string,
	): Promise<Result<GitHubOrgMembership, GitHubAppError>> {
		this.record("org_membership_via_installation", Number(installation_id), `/orgs/${org}/memberships/${login}`);
		const guarded = this.guard<GitHubOrgMembership>();
		if (guarded !== null) return guarded;
		if (!/^\d+$/.test(installation_id)) return err({ kind: "not_found", status: 404, message: "Not Found" });
		if (!this.state.installations.has(Number(installation_id)))
			return err({ kind: "not_found", status: 404, message: "Not Found" });
		const user = this.user_by_login(login);
		const role = user === undefined ? undefined : this.state.org_roles.get(org)?.get(user.id);
		if (user === undefined || role === undefined) return err({ kind: "not_found", status: 404, message: "Not Found" });
		this.consume_quota(Number(installation_id));
		return ok({ org, role, state: this.membership_state(org, user.id) });
	}

	async user_by_id(installation_id: string, github_id: number): Promise<Result<GitHubAppUser, GitHubAppError>> {
		this.record("user_by_id", Number(installation_id), `/user/${String(github_id)}`);
		const guarded = this.guard<GitHubAppUser>();
		if (guarded !== null) return guarded;
		if (!/^\d+$/.test(installation_id)) return err({ kind: "not_found", status: 404, message: "Not Found" });
		if (!this.state.installations.has(Number(installation_id)))
			return err({ kind: "not_found", status: 404, message: "Not Found" });
		const user = this.state.users.find((candidate) => candidate.id === github_id);
		if (user === undefined) return err({ kind: "not_found", status: 404, message: "Not Found" });
		this.consume_quota(Number(installation_id));
		return ok({ id: user.id, login: user.login });
	}

	/** The in-memory twin of `AppTokenSource.user_token_from_code` — maps a
	 * seeded `code` to that user's `ghu_` token so claim tests can run the
	 * AD-3 flow without the HTTP exchange. */
	async user_token_from_code(code: string): Promise<Result<string, GitHubAppError>> {
		this.record("user_token_from_code", null, "/login/oauth/access_token");
		const user_id = this.state.codes.get(code);
		if (user_id === undefined) return err({ kind: "validation", status: 400, message: "bad_verification_code" });
		return ok(`ghu_${String(user_id)}`);
	}

	/** Task 6.3 — the revoke log. Test-only state; the production provider
	 * never records tokens anywhere. */
	revocations: string[] = [];

	async user_token_revoke(token: string): Promise<Result<void, GitHubAppError>> {
		this.record("user_token_revoke", null, "/applications/:client_id/token");
		const guarded = this.guard<undefined>();
		if (guarded !== null) return guarded;
		this.revocations.push(token);
		return ok(undefined);
	}
}
