/**
 * GitHubAppProvider (devpad-inbox task 1.2). The in-memory implementation
 * is exercised as the fake under test (per-installation rate pools, ETags,
 * call counters, fake users/orgs); the HTTP implementation runs against a
 * scripted injected `fetch` with an in-test generated keypair — 304 →
 * not_modified, Zod parsing, error mapping, rate-header reporting, and the
 * never-retry contract on `issue_create`.
 */

import { beforeEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import {
	GITHUB_API_URL,
	http_github_app_provider,
	InMemoryGitHubAppProvider,
	in_memory_state,
	type GitHubIssue,
	type OnRate,
} from "../app-provider";
import { create_app_token_source, reset_installation_token_cache, type AppTokenCredentials } from "../app-token";

const START_MS = 1_700_000_000_000;

const clock = (): number => START_MS;

const issue = (overrides: Partial<GitHubIssue> & { number: number }): GitHubIssue => ({
	id: overrides.number * 10,
	node_id: `node_${String(overrides.number)}`,
	title: `Issue ${String(overrides.number)}`,
	body: null,
	state: "open",
	state_reason: null,
	labels: [],
	author_login: "someone",
	author_association: "none",
	comments: 0,
	html_url: `https://github.test.invalid/o/r/issues/${String(overrides.number)}`,
	updated_at: "2026-01-01T00:00:00Z",
	closed_at: null,
	is_pull_request: false,
	...overrides,
});

describe("InMemoryGitHubAppProvider", () => {
	beforeEach(() => {
		// the module-scope token cache is shared across provider instances
		reset_installation_token_cache();
	});

	const make = (on_rate?: OnRate) => {
		const provider = new InMemoryGitHubAppProvider({ clock, on_rate });
		provider.state.users.push({ id: 7, login: "alice" });
		provider.state.installations.set(4321, {
			id: 4321,
			account: { id: 7, login: "alice", type: "User" },
			repository_selection: "all",
			permissions: { issues: "write" },
			suspended_at: null,
		});
		provider.state.installations.set(9999, {
			id: 9999,
			account: { id: 8, login: "bob", type: "User" },
			repository_selection: "selected",
			permissions: {},
			suspended_at: null,
		});
		provider.state.repos.set(4321, [{ id: 1, full_name: "o/r", archived: false }]);
		provider.state.issues.set("o/r", [issue({ number: 1 }), issue({ number: 2, state: "closed" })]);
		provider.state.org_roles.set("org", new Map([[7, "admin"]]));
		return provider;
	};

	test("installation_get and installation_repos resolve from state; unknown ids 404", async () => {
		const provider = make();

		const installation = await provider.installation_get("4321");
		expect(installation.ok).toBe(true);
		if (installation.ok) expect(installation.value.account?.login).toBe("alice");

		const repos = await provider.installation_repos("4321");
		expect(repos.ok).toBe(true);
		if (repos.ok) expect(repos.value).toEqual([{ id: 1, full_name: "o/r", archived: false }]);

		const missing = await provider.installation_get("12345");
		expect(missing.ok).toBe(false);
		if (!missing.ok) expect(missing.error.kind).toBe("not_found");
	});

	test("issues_list: 304 on matching etag (no quota consumed), fresh list otherwise", async () => {
		const rates: Array<{ installation_id: string; remaining: number }> = [];
		const provider = make((installation_id, rate) => rates.push({ installation_id, remaining: rate.remaining }));

		const first = await provider.issues_list("4321", { repo: "o/r", state: "all" });
		expect(first.ok).toBe(true);
		if (!first.ok) return;
		if ("not_modified" in first.value) return;
		expect(first.value.issues).toHaveLength(2);
		expect(first.value.next_page).toBeNull();
		expect(first.value.etag).not.toBeNull();
		expect(rates.at(-1)?.remaining).toBe(4999);

		const cached = await provider.issues_list("4321", {
			repo: "o/r",
			state: "all",
			etag: first.value.etag ?? undefined,
		});
		expect(cached.ok).toBe(true);
		if (!cached.ok) return;
		expect(cached.value).toEqual({ not_modified: true });
		// A 304 costs no quota.
		expect(rates.at(-1)?.remaining).toBe(4999);
		expect(provider.count("issues_list")).toBe(2);

		// Mutating the list invalidates the ETag → a real response again.
		provider.state.issues.get("o/r")?.push(issue({ number: 3 }));
		const second = await provider.issues_list("4321", {
			repo: "o/r",
			state: "all",
			etag: first.value.etag ?? undefined,
		});
		expect(second.ok).toBe(true);
		if (!second.ok) return;
		if ("not_modified" in second.value) return;
		expect(second.value.issues).toHaveLength(3);
	});

	test("issues_list filters by state and since, and marks pull requests", async () => {
		const provider = make();
		provider.state.issues.set("o/r", [
			issue({ number: 1 }),
			issue({ number: 2, state: "closed" }),
			issue({ number: 3, updated_at: "2026-06-01T00:00:00Z" }),
			issue({ number: 4, updated_at: "2026-06-01T00:00:00Z", is_pull_request: true }),
		]);

		const open_only = await provider.issues_list("4321", { repo: "o/r", state: "open" });
		expect(open_only.ok).toBe(true);
		if (!open_only.ok) return;
		if ("not_modified" in open_only.value) return;
		expect(open_only.value.issues.map((i) => i.number)).toEqual([1, 3, 4]);

		const since = await provider.issues_list("4321", {
			repo: "o/r",
			state: "all",
			since: "2026-02-01T00:00:00Z",
		});
		expect(since.ok).toBe(true);
		if (!since.ok) return;
		if ("not_modified" in since.value) return;
		expect(since.value.issues.map((i) => i.number)).toEqual([3, 4]);

		const with_pr = await provider.issues_list("4321", { repo: "o/r", state: "all" });
		if (!with_pr.ok) return;
		if ("not_modified" in with_pr.value) return;
		const pr = with_pr.value.issues.find((i) => i.number === 4);
		expect(pr?.is_pull_request).toBe(true);
	});

	test("issue_create appends a numbered issue and consumes quota", async () => {
		const rates: Array<{ installation_id: string; remaining: number }> = [];
		const provider = make((installation_id, rate) => rates.push({ installation_id, remaining: rate.remaining }));

		const created = await provider.issue_create("4321", { repo: "o/r", title: "New", body: "Body" });
		expect(created.ok).toBe(true);
		if (!created.ok) return;
		expect(created.value.number).toBe(3);
		expect(created.value.state).toBe("open");
		expect(provider.state.issues.get("o/r")).toHaveLength(3);
		expect(rates.at(-1)?.remaining).toBe(4999);
	});

	test("rate pools are PER INSTALLATION (AD-9) — one never drains the other", async () => {
		const rates: Array<{ installation_id: string; remaining: number }> = [];
		const provider = make((installation_id, rate) => rates.push({ installation_id, remaining: rate.remaining }));

		provider.state.repos.set(9999, [{ id: 2, full_name: "o/other", archived: false }]);
		provider.state.issues.set("o/other", [issue({ number: 1 })]);

		await provider.issues_list("4321", { repo: "o/r", state: "all" });
		await provider.issues_list("4321", { repo: "o/r", state: "all" });
		await provider.issues_list("9999", { repo: "o/other", state: "all" });

		expect(provider.state.rate.get(4321)?.remaining).toBe(4998);
		expect(provider.state.rate.get(9999)?.remaining).toBe(4999);
		expect(rates.filter((r) => r.installation_id === "9999")).toHaveLength(1);
	});

	test("user-token calls resolve fake users, installations and org roles; unknown tokens 401", async () => {
		const provider = make();
		provider.state.installations_by_user.set(7, [4321]);

		const user = await provider.user("ghu_7");
		expect(user.ok).toBe(true);
		if (user.ok) expect(user.value.login).toBe("alice");

		const bad = await provider.user("ghu_unknown");
		expect(bad.ok).toBe(false);
		if (!bad.ok) expect(bad.error.kind).toBe("unauthorized");

		const installations = await provider.user_installations("ghu_7");
		expect(installations.ok).toBe(true);
		if (installations.ok) expect(installations.value.map((i) => i.id)).toEqual([4321]);

		const membership = await provider.org_membership("ghu_7", "org");
		expect(membership.ok).toBe(true);
		if (membership.ok) expect(membership.value).toEqual({ org: "org", role: "admin", state: "active" });

		const no_membership = await provider.org_membership("ghu_7", "other-org");
		expect(no_membership.ok).toBe(false);
		if (!no_membership.ok) expect(no_membership.error.kind).toBe("not_found");
	});

	test("the failure knob fails every call with the typed error", async () => {
		const provider = make();
		provider.failure = { kind: "rate_limited", status: 429, message: "slow down", retry_after: 60 };

		const listed = await provider.issues_list("4321", { repo: "o/r", state: "all" });
		expect(listed.ok).toBe(false);
		if (!listed.ok) expect(listed.error.kind).toBe("rate_limited");
	});

	test("user_token_from_code maps a seeded code to that user's token", async () => {
		const provider = make();
		provider.state.codes.set("code-7", 7);

		const token = await provider.user_token_from_code("code-7");
		expect(token.ok).toBe(true);
		if (token.ok) expect(token.value).toBe("ghu_7");

		const unknown = await provider.user_token_from_code("nope");
		expect(unknown.ok).toBe(false);
	});

	test("task 6.3 — membership via installation resolves role AND state; pending is served", async () => {
		const provider = make();
		provider.state.org_membership_states.set("org", new Map([[7, "pending"]]));

		const membership = await provider.org_membership_via_installation("4321", "org", "alice");
		expect(membership.ok).toBe(true);
		if (membership.ok) expect(membership.value).toEqual({ org: "org", role: "admin", state: "pending" });

		const unknown_login = await provider.org_membership_via_installation("4321", "org", "nobody");
		expect(unknown_login.ok).toBe(false);
		if (!unknown_login.ok) expect(unknown_login.error.kind).toBe("not_found");

		// user-token path honours the pending state too (the claim's L1 check)
		const claim_view = await provider.org_membership("ghu_7", "org");
		if (claim_view.ok) expect(claim_view.value.state).toBe("pending");
	});

	test("task 6.3 — user_by_id resolves the CURRENT login of a renamed user", async () => {
		const provider = make();
		provider.state.users[0] = { id: 7, login: "renamed-alice" };

		const resolved = await provider.user_by_id("4321", 7);
		expect(resolved.ok).toBe(true);
		if (resolved.ok) expect(resolved.value).toEqual({ id: 7, login: "renamed-alice" });

		const missing = await provider.user_by_id("4321", 12345);
		expect(missing.ok).toBe(false);
		if (!missing.ok) expect(missing.error.kind).toBe("not_found");
	});

	test("task 6.3 — user_token_revoke records the revocation and succeeds", async () => {
		const provider = make();

		const revoked = await provider.user_token_revoke("ghu_7");
		expect(revoked.ok).toBe(true);
		expect(provider.revocations).toEqual(["ghu_7"]);
	});

	test("task 6.3 — installation_get is an App-JWT call: it consumes NO installation quota (L6)", async () => {
		const rates: Array<{ installation_id: string; remaining: number }> = [];
		const provider = make((installation_id, rate) => rates.push({ installation_id, remaining: rate.remaining }));

		const installation = await provider.installation_get("4321");
		expect(installation.ok).toBe(true);
		// No rate report, no pool draw — the App JWT has its own pool.
		expect(rates).toEqual([]);
		const pool = provider.state.rate.get(4321);
		expect(pool === undefined || pool.remaining === 5000).toBe(true);
	});
});

describe("in_memory_state", () => {
	test("starts empty with no rate pools (pools materialise on first use)", () => {
		const state = in_memory_state();
		expect(state.installations.size).toBe(0);
		expect(state.issues.size).toBe(0);
		expect(state.rate.size).toBe(0);
	});
});

// ---------------------------------------------------------------------------
// HTTP implementation over a scripted fetch + in-test generated keypair
// ---------------------------------------------------------------------------

type ScriptedResponse = { status: number; body?: string; headers?: Record<string, string> };
type RecordedRequest = { url: string; method: string; headers: Headers; body: string | undefined };

/** Scripted fetch: each entry answers one request in order. */
const scripted_fetch = (responses: ScriptedResponse[]) => {
	const requests: RecordedRequest[] = [];
	const fetch_impl = (async (url: string | URL | Request, init?: RequestInit) => {
		const headers = new Headers(init?.headers);
		requests.push({
			url: String(url),
			method: init?.method ?? "GET",
			headers,
			body: typeof init?.body === "string" ? init.body : undefined,
		});
		const next = responses.shift();
		if (next === undefined) throw new Error("scripted fetch exhausted");
		return new Response(next.body ?? "", { status: next.status, headers: next.headers });
	}) as typeof fetch;
	return { requests, fetch_impl, count: () => requests.length };
};

/** First response mints an installation token; `then` answers the real call. */
const with_token_exchange = (then: ScriptedResponse): ScriptedResponse[] => [
	{
		status: 201,
		body: JSON.stringify({ token: "gho_installation", expires_at: new Date(START_MS + 600_000).toISOString() }),
	},
	then,
];

const rate_limit_headers = {
	"x-ratelimit-remaining": "4978",
	"x-ratelimit-limit": "5000",
	"x-ratelimit-reset": "1900000000",
};

const make_pkcs8_pem = async (): Promise<string> => {
	const keypair = await crypto.subtle.generateKey(
		{ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
		true,
		["sign", "verify"],
	);
	if (!("publicKey" in keypair)) throw new Error("expected a CryptoKeyPair");
	const der = await crypto.subtle.exportKey("pkcs8", keypair.privateKey);
	const b64 = btoa(String.fromCharCode(...new Uint8Array(der)));
	return `-----BEGIN PRIVATE KEY-----\n${b64}\n-----END PRIVATE KEY-----`;
};

let shared_pem: string | null = null;

const credentials_with_key = async (): Promise<AppTokenCredentials> => {
	// one RSA keypair for the whole file — keygen is by far the slowest part
	// of these tests and bun's default 5s per-test timeout otherwise bites
	shared_pem ??= await make_pkcs8_pem();
	return {
		app_id: "9912",
		private_key: shared_pem,
		client_id: "client-id-value",
		client_secret: "client-secret-value",
	};
};

describe("http_github_app_provider", () => {
	beforeEach(() => {
		reset_installation_token_cache();
	});

	test("issues_list maps a 304 to not_modified and reports rate headers", async () => {
		const credentials = await credentials_with_key();
		const { requests, fetch_impl } = scripted_fetch(with_token_exchange({ status: 304, headers: rate_limit_headers }));
		const rates: Array<{ installation_id: string; remaining: number }> = [];
		const provider = http_github_app_provider({
			credentials,
			fetch_impl,
			clock,
			on_rate: (installation_id, rate) => rates.push({ installation_id, remaining: rate.remaining }),
		});

		const result = await provider.issues_list("4321", { repo: "o/r", state: "all", etag: '"abc"' });

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value).toEqual({ not_modified: true });

		expect(requests).toHaveLength(2);
		const list = requests[1];
		expect(list?.url).toBe(`${GITHUB_API_URL}/repos/o/r/issues?state=all&per_page=100`);
		expect(list?.headers.get("if-none-match")).toBe('"abc"');
		expect(list?.headers.get("authorization")).toBe("Bearer gho_installation");
		expect(rates).toEqual([{ installation_id: "4321", remaining: 4978 }]);
	});

	test("issues_list parses issues, etag and the Link header's next page; PRs are marked", async () => {
		const credentials = await credentials_with_key();
		const body = JSON.stringify([
			{
				id: 1,
				number: 1,
				node_id: "n1",
				title: "One",
				body: null,
				state: "open",
				state_reason: null,
				labels: ["bug", { name: "p1" }],
				user: { login: "someone" },
				author_association: "none",
				comments: 0,
				html_url: "https://github.test.invalid/o/r/issues/1",
				updated_at: "2026-01-01T00:00:00Z",
				closed_at: null,
			},
			{
				id: 2,
				number: 2,
				node_id: "n2",
				title: "PR",
				body: null,
				state: "open",
				state_reason: null,
				labels: [],
				user: { login: "someone" },
				author_association: "none",
				comments: 0,
				html_url: "https://github.test.invalid/o/r/pull/2",
				updated_at: "2026-01-01T00:00:00Z",
				closed_at: null,
				pull_request: { url: "https://github.test.invalid/o/r/pull/2" },
			},
		]);
		const { requests, fetch_impl } = scripted_fetch(
			with_token_exchange({
				status: 200,
				body,
				headers: {
					etag: '"etag-1"',
					link: `<${GITHUB_API_URL}/repos/o/r/issues?state=all&per_page=100&page=2>; rel="next"`,
					...rate_limit_headers,
				},
			}),
		);
		const provider = http_github_app_provider({ credentials, fetch_impl, clock });

		const result = await provider.issues_list("4321", { repo: "o/r", state: "all" });

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		if ("not_modified" in result.value) return;
		expect(result.value.etag).toBe('"etag-1"');
		expect(result.value.next_page).toBe(2);
		expect(result.value.issues).toHaveLength(2);
		expect(result.value.issues[0]?.labels).toEqual(["bug", "p1"]);
		expect(result.value.issues[0]?.author_login).toBe("someone");
		expect(result.value.issues[1]?.is_pull_request).toBe(true);
		expect(requests[1]?.url).toBe(`${GITHUB_API_URL}/repos/o/r/issues?state=all&per_page=100`);
	});

	test("issue_create sends the POST body and is NEVER retried on a 5xx", async () => {
		const credentials = await credentials_with_key();
		const { requests, fetch_impl, count } = scripted_fetch(
			with_token_exchange({ status: 500, body: JSON.stringify({ message: "boom" }) }),
		);
		const provider = http_github_app_provider({ credentials, fetch_impl, clock });

		const result = await provider.issue_create("4321", { repo: "o/r", title: "T", body: "B", labels: ["x"] });

		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.kind).toBe("internal");
		expect(count()).toBe(2);
		const post = requests[1];
		expect(post?.method).toBe("POST");
		const sent: unknown = JSON.parse(post?.body ?? "");
		const parsed = z.object({ title: z.string(), body: z.string(), labels: z.array(z.string()) }).parse(sent);
		expect(parsed).toEqual({ title: "T", body: "B", labels: ["x"] });
	});

	test("error mapping: 404 → not_found, 401 → unauthorized, 429 → rate_limited with retry_after", async () => {
		const credentials = await credentials_with_key();
		// The module-scope token cache is keyed by installation id, so each
		// sub-provider mints (and caches) its OWN installation's token.
		const provider_404 = http_github_app_provider({
			credentials,
			fetch_impl: scripted_fetch(with_token_exchange({ status: 404, body: JSON.stringify({ message: "Not Found" }) }))
				.fetch_impl,
			clock,
		});
		const missing = await provider_404.issue_get("4401", { repo: "o/r", number: 99 });
		expect(missing.ok).toBe(false);
		if (!missing.ok) expect(missing.error.kind).toBe("not_found");

		const provider_401 = http_github_app_provider({
			credentials,
			fetch_impl: scripted_fetch(
				with_token_exchange({ status: 401, body: JSON.stringify({ message: "Bad credentials" }) }),
			).fetch_impl,
			clock,
		});
		const denied = await provider_401.issues_list("4402", { repo: "o/r", state: "all" });
		expect(denied.ok).toBe(false);
		if (!denied.ok) expect(denied.error.kind).toBe("unauthorized");

		const provider_429 = http_github_app_provider({
			credentials,
			fetch_impl: scripted_fetch(
				with_token_exchange({
					status: 429,
					body: JSON.stringify({ message: "rate limit" }),
					headers: { "retry-after": "42" },
				}),
			).fetch_impl,
			clock,
		});
		const limited = await provider_429.issues_list("4403", { repo: "o/r", state: "all" });
		expect(limited.ok).toBe(false);
		if (!limited.ok && limited.error.kind === "rate_limited") expect(limited.error.retry_after).toBe(42);
	});

	test("a malformed success body is a typed decode error; empty credentials are not_configured", async () => {
		const credentials = await credentials_with_key();

		const provider_decode = http_github_app_provider({
			credentials,
			fetch_impl: scripted_fetch(with_token_exchange({ status: 200, body: JSON.stringify([{ nope: true }]) }))
				.fetch_impl,
			clock,
		});
		const decode = await provider_decode.issues_list("4321", { repo: "o/r", state: "all" });
		expect(decode.ok).toBe(false);
		if (!decode.ok) expect(decode.error.kind).toBe("decode");

		const provider_unconfigured = http_github_app_provider({
			credentials: { app_id: "", private_key: "", client_id: "", client_secret: "" },
			fetch_impl: scripted_fetch([]).fetch_impl,
			clock,
		});
		const unconfigured = await provider_unconfigured.issues_list("4321", { repo: "o/r", state: "all" });
		expect(unconfigured.ok).toBe(false);
		if (!unconfigured.ok) expect(unconfigured.error.kind).toBe("not_configured");
	});

	test("user calls use the raw user token; org membership parses the nested org login", async () => {
		const credentials = await credentials_with_key();
		const { requests, fetch_impl } = scripted_fetch([
			{ status: 200, body: JSON.stringify({ id: 7, login: "alice" }), headers: rate_limit_headers },
			{ status: 200, body: JSON.stringify({ role: "admin", state: "active", organization: { login: "f0rbit" } }) },
		]);
		const provider = http_github_app_provider({ credentials, fetch_impl, clock });

		const user = await provider.user("ghu_user_token");
		expect(user.ok).toBe(true);
		if (user.ok) expect(user.value).toEqual({ id: 7, login: "alice" });
		expect(requests[0]?.headers.get("authorization")).toBe("Bearer ghu_user_token");

		const membership = await provider.org_membership("ghu_user_token", "f0rbit");
		expect(membership.ok).toBe(true);
		if (membership.ok) expect(membership.value).toEqual({ org: "f0rbit", role: "admin", state: "active" });
		expect(requests[1]?.url).toBe(`${GITHUB_API_URL}/user/memberships/orgs/f0rbit`);
	});

	test("installation_get uses the App JWT (not an installation token)", async () => {
		const credentials = await credentials_with_key();
		const { requests, fetch_impl } = scripted_fetch([
			{
				status: 200,
				body: JSON.stringify({
					id: 4321,
					account: { id: 7, login: "alice", type: "User" },
					repository_selection: "all",
					permissions: { issues: "write" },
					suspended_at: null,
				}),
				headers: rate_limit_headers,
			},
		]);
		const provider = http_github_app_provider({ credentials, fetch_impl, clock });

		const installation = await provider.installation_get("4321");
		expect(installation.ok).toBe(true);
		if (!installation.ok) return;
		expect(installation.value).toEqual({
			id: 4321,
			account: { id: 7, login: "alice", type: "User" },
			repository_selection: "all",
			permissions: { issues: "write" },
			suspended_at: null,
		});
		expect(requests[0]?.url).toBe(`${GITHUB_API_URL}/app/installations/4321`);
		expect(requests[0]?.headers.get("authorization")?.startsWith("Bearer ey")).toBe(true);
	});

	test("the installation token is minted once and cached per installation across calls", async () => {
		const credentials = await credentials_with_key();
		const { requests, fetch_impl, count } = scripted_fetch([
			{
				status: 201,
				body: JSON.stringify({ token: "gho_installation", expires_at: new Date(START_MS + 600_000).toISOString() }),
			},
			{
				status: 200,
				body: JSON.stringify({ total_count: 1, repositories: [{ id: 1, full_name: "o/r", archived: false }] }),
			},
			{
				status: 200,
				body: JSON.stringify({
					id: 1,
					number: 1,
					node_id: "n1",
					title: "One",
					body: null,
					state: "open",
					state_reason: null,
					labels: [],
					user: { login: "s" },
					author_association: "none",
					comments: 0,
					html_url: "https://github.test.invalid/o/r/issues/1",
					updated_at: "2026-01-01T00:00:00Z",
					closed_at: null,
				}),
				headers: rate_limit_headers,
			},
		]);
		const provider = http_github_app_provider({ credentials, fetch_impl, clock });

		await provider.installation_repos("4321");
		await provider.issue_get("4321", { repo: "o/r", number: 1 });

		// One mint, two calls — the second reused the cached installation token.
		expect(count()).toBe(3);
		expect(requests[1]?.headers.get("authorization")).toBe("Bearer gho_installation");
		expect(requests[2]?.headers.get("authorization")).toBe("Bearer gho_installation");
	});

	test("create_app_token_source stays importable here and mints through the same module", async () => {
		const credentials = await credentials_with_key();
		const { fetch_impl } = scripted_fetch([
			{
				status: 201,
				body: JSON.stringify({ token: "gho_source", expires_at: new Date(START_MS + 600_000).toISOString() }),
			},
		]);
		const source = create_app_token_source(credentials, { clock, fetch_impl });
		const token = await source.installation_token("4321");
		expect(token.ok).toBe(true);
		if (token.ok) expect(token.value).toBe("gho_source");
	});

	test("task 6.3 — installation_get reports rate under null (L6): no on_rate fires", async () => {
		const credentials = await credentials_with_key();
		const rates: string[] = [];
		const { requests, fetch_impl } = scripted_fetch([
			{
				status: 200,
				body: JSON.stringify({
					id: 4321,
					account: { id: 7, login: "alice", type: "User" },
					repository_selection: "all",
					permissions: { issues: "write" },
					suspended_at: null,
				}),
				headers: rate_limit_headers,
			},
		]);
		const provider = http_github_app_provider({
			credentials,
			fetch_impl,
			clock,
			on_rate: (installation_id) => rates.push(installation_id),
		});

		const installation = await provider.installation_get("4321");
		expect(installation.ok).toBe(true);
		// An App-JWT call has no installation rate pool — never attributed to it.
		expect(rates).toEqual([]);
		expect(requests[0]?.url).toBe(`${GITHUB_API_URL}/app/installations/4321`);
	});

	test("task 6.3 — org_membership_via_installation uses the installation token on the /orgs endpoint", async () => {
		const credentials = await credentials_with_key();
		const { requests, fetch_impl } = scripted_fetch([
			...with_token_exchange({
				status: 200,
				body: JSON.stringify({ role: "admin", state: "active", organization: { login: "f0rbit" } }),
				headers: rate_limit_headers,
			}),
			{ status: 404, body: JSON.stringify({ message: "Not Found" }) },
		]);
		const provider = http_github_app_provider({ credentials, fetch_impl, clock });

		const membership = await provider.org_membership_via_installation("4321", "f0rbit", "alice");
		expect(membership.ok).toBe(true);
		if (membership.ok) expect(membership.value).toEqual({ org: "f0rbit", role: "admin", state: "active" });
		expect(requests[1]?.url).toBe(`${GITHUB_API_URL}/orgs/f0rbit/memberships/alice`);
		expect(requests[1]?.headers.get("authorization")).toBe("Bearer gho_installation");

		const not_found = await provider.org_membership_via_installation("4321", "f0rbit", "ghost");
		expect(not_found.ok).toBe(false);
		if (!not_found.ok) expect(not_found.error.kind).toBe("not_found");
	});

	test("task 6.3 — user_by_id hits /user/:id with the installation token", async () => {
		const credentials = await credentials_with_key();
		const { requests, fetch_impl } = scripted_fetch(
			with_token_exchange({
				status: 200,
				body: JSON.stringify({ id: 7, login: "renamed-alice" }),
				headers: rate_limit_headers,
			}),
		);
		const provider = http_github_app_provider({ credentials, fetch_impl, clock });

		const user = await provider.user_by_id("4321", 7);
		expect(user.ok).toBe(true);
		if (user.ok) expect(user.value).toEqual({ id: 7, login: "renamed-alice" });
		expect(requests[1]?.url).toBe(`${GITHUB_API_URL}/user/7`);
	});

	test("task 6.3 — user_token_revoke DELETEs with basic auth and never logs the token", async () => {
		const credentials = await credentials_with_key();
		const { requests, fetch_impl } = scripted_fetch([{ status: 204 }]);
		const provider = http_github_app_provider({ credentials, fetch_impl, clock });

		const revoked = await provider.user_token_revoke("ghu_super_secret");
		expect(revoked.ok).toBe(true);
		expect(requests[0]?.url).toBe(`${GITHUB_API_URL}/applications/${credentials.client_id}/token`);
		expect(requests[0]?.method).toBe("DELETE");
		expect(requests[0]?.headers.get("authorization")).toBe(
			`Basic ${btoa(`${credentials.client_id}:${credentials.client_secret}`)}`,
		);
		// the token rides the body only
		expect(requests[0]?.body).toBe(JSON.stringify({ access_token: "ghu_super_secret" }));
		expect(requests[0]?.headers.get("authorization")).not.toContain("ghu_super_secret");

		const failure = await http_github_app_provider({
			credentials,
			fetch_impl: scripted_fetch([{ status: 422, body: JSON.stringify({ message: "already revoked" }) }]).fetch_impl,
			clock,
		}).user_token_revoke("ghu_x");
		expect(failure.ok).toBe(false);
		if (!failure.ok) expect(failure.error.kind).toBe("validation");
	});
});
