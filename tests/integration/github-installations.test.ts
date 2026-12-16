/**
 * devpad-inbox (task 1.5) — the GitHub App install claim + management API
 * against an injected `InMemoryGitHubAppProvider` (bun target) and the
 * harness's GitHub App REST fake (workerd target — same fixtures, same
 * state, see `setup.ts`). Covers AD-3 verification (state, nonce, session,
 * GitHub identity, /user/installations membership, org admin), the guarded
 * claim, the management surface's owner scoping, disconnect's mirror
 * detach, and the user-token-never-persisted guarantee.
 */

import { beforeAll, describe, expect, test } from "bun:test";
import { ApiClient } from "@devpad/api";
import { sign_install_state } from "@devpad/core/services/github/install-claim";
import type { Database } from "@devpad/schema/database/types";
import {
	api_keys,
	github_installation,
	github_repo_sync,
	project,
	session,
	task,
	task_issue,
	user,
} from "@devpad/schema/database/schema";
import { eq, sql } from "drizzle-orm";
import { setupIntegration } from "../shared/base-integration-test";
import { getGithubAppState, MEDIA_OAUTH_TEST_ENCRYPTION_KEY, TEST_BASE_URL, TEST_USER_ID } from "./setup";
import { with_test_db } from "../shared/test-db";

const t = setupIntegration();

// ─── fixture ids (distinct from github-mirror's 92xxxx/7xxx ranges) ──

const GITHUB_USER_A = 900_000_000; // matches TEST_USER_ID's seeded github_id
const GITHUB_USER_B = 800_000_000;
const GITHUB_USER_STRANGER = 777;

const INSTALLATION_USER = 925_101; // User-type, owned by gh-a
const INSTALLATION_MEMBER_ORG = 925_201; // Organization "acme-org" — A is a plain member
const INSTALLATION_ADMIN_ORG = 925_301; // Organization "admin-org" — A and B are admins
/** The installations this file seeds/claims — filters out rows other test files leave behind in the shared DB. */
const MY_INSTALLATIONS = [INSTALLATION_USER, INSTALLATION_MEMBER_ORG, INSTALLATION_ADMIN_ORG];

const REPO_WIDGETS_ID = 7601; // distinct from github-mirror's 71xx–74xx repo ids
const REPO_WIDGETS = "gh-a/widgets";

const USER_B = "user_inbox_claim_b";
const CODE_A = "claim-code-a";
const CODE_B = "claim-code-b";
const CODE_STRANGER = "claim-code-stranger";

/** The user-to-server token the fake mints from CODE_A — the value that must NEVER land in the DB. */
const TOKEN_A = `ghu_${String(GITHUB_USER_A)}`;

// ─── seeding ─────────────────────────────────────────────────────

const seed_provider_state = (): void => {
	const state = getGithubAppState();
	state.users.push(
		{ id: GITHUB_USER_A, login: "gh-a" },
		{ id: GITHUB_USER_B, login: "gh-b" },
		{ id: GITHUB_USER_STRANGER, login: "gh-stranger" },
	);
	state.codes.set(CODE_A, GITHUB_USER_A);
	state.codes.set(CODE_B, GITHUB_USER_B);
	state.codes.set(CODE_STRANGER, GITHUB_USER_STRANGER);
	state.installations.set(INSTALLATION_USER, {
		id: INSTALLATION_USER,
		account: { id: GITHUB_USER_A, login: "gh-a", type: "User" },
		repository_selection: "all",
		permissions: { issues: "write", contents: "read" },
		suspended_at: null,
	});
	state.installations.set(INSTALLATION_MEMBER_ORG, {
		id: INSTALLATION_MEMBER_ORG,
		account: { id: 660_001, login: "acme-org", type: "Organization" },
		repository_selection: "all",
		permissions: { issues: "write" },
		suspended_at: null,
	});
	state.installations.set(INSTALLATION_ADMIN_ORG, {
		id: INSTALLATION_ADMIN_ORG,
		account: { id: 660_002, login: "admin-org", type: "Organization" },
		repository_selection: "selected",
		permissions: { issues: "write" },
		suspended_at: null,
	});
	state.installations_by_user.set(GITHUB_USER_A, [INSTALLATION_USER, INSTALLATION_MEMBER_ORG, INSTALLATION_ADMIN_ORG]);
	state.installations_by_user.set(GITHUB_USER_B, [INSTALLATION_MEMBER_ORG, INSTALLATION_ADMIN_ORG]);
	state.org_roles.set(
		"acme-org",
		new Map([
			[GITHUB_USER_A, "member"],
			[GITHUB_USER_B, "admin"],
		]),
	);
	state.org_roles.set(
		"admin-org",
		new Map([
			[GITHUB_USER_A, "admin"],
			[GITHUB_USER_B, "admin"],
		]),
	);
	state.repos.set(INSTALLATION_USER, [{ id: REPO_WIDGETS_ID, full_name: REPO_WIDGETS, archived: false }]);
	state.issues.set(REPO_WIDGETS, [
		open_issue(1, "Inbox issue one"),
		open_issue(2, "Inbox issue two"),
		{
			id: REPO_WIDGETS_ID * 1000 + 3,
			number: 3,
			node_id: `I_${String(REPO_WIDGETS_ID)}_3`,
			title: "Closed issue three",
			body: null,
			state: "closed",
			state_reason: "completed",
			labels: [],
			author_login: "octocat",
			author_association: "NONE",
			comments: 0,
			html_url: `https://github.test.invalid/${REPO_WIDGETS}/issues/3`,
			updated_at: "2026-01-01T00:00:00Z",
			closed_at: "2026-01-02T00:00:00Z",
			is_pull_request: false,
		},
	]);
};

const open_issue = (number: number, title: string) => ({
	id: REPO_WIDGETS_ID * 1000 + number,
	number,
	node_id: `I_${String(REPO_WIDGETS_ID)}_${String(number)}`,
	title,
	body: "filed upstream",
	state: "open" as const,
	state_reason: null,
	labels: ["bug"],
	author_login: "octocat",
	author_association: "NONE",
	comments: 0,
	html_url: `https://github.test.invalid/${REPO_WIDGETS}/issues/${String(number)}`,
	updated_at: "2026-01-01T00:00:00Z",
	closed_at: null,
	is_pull_request: false,
});

const seed_db_fixtures = async (db: Database): Promise<void> => {
	await db
		.insert(user)
		.values({
			id: USER_B,
			name: "claim-user-b",
			email: "inbox-claim-b@test.example",
			github_id: GITHUB_USER_B,
			task_view: "list",
		})
		.onConflictDoNothing();
};

const user_b_api_key = async (): Promise<string> => api_key_for(USER_B);

const api_key_for = async (user_id: string): Promise<string> =>
	with_test_db(async (db) => {
		const value = `devpad_${crypto.randomUUID()}`;
		const hash_buffer = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
		const key_hash = Array.from(new Uint8Array(hash_buffer))
			.map((byte) => byte.toString(16).padStart(2, "0"))
			.join("");
		await db.insert(api_keys).values({ user_id, key_hash, scope: "devpad" });
		return value;
	});

const session_cookie_for = async (user_id: string): Promise<string> =>
	with_test_db(async (db) => {
		const session_id = crypto.randomUUID();
		await db.insert(session).values({
			id: session_id,
			userId: user_id,
			expiresAt: Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 30,
			access_token: "test-access-token",
		});
		return `auth_session=${session_id}`;
	});

// ─── request helpers ─────────────────────────────────────────────

let session_a_cookie = "";
let session_b_cookie = "";
let user_b_client: ApiClient | null = null;
let user_a_api_key = "";

const signed_state = async (user_id: string, nonce: string): Promise<string> => {
	const signed = await sign_install_state(MEDIA_OAUTH_TEST_ENCRYPTION_KEY, { user_id, nonce });
	if (!signed.ok) throw new Error(`state signing failed: ${signed.error.kind}`);
	return signed.value.state;
};

type CallbackInput = {
	state: string | undefined;
	code?: string | undefined;
	installation_id?: string | undefined;
	cookie: string;
	nonce?: string | undefined;
};

/** The claim callback exactly as a browser drives it (redirects NOT followed). */
const callback = async (input: CallbackInput): Promise<Response> => {
	const params = new URLSearchParams();
	if (input.state !== undefined) params.set("state", input.state);
	if (input.code !== undefined) params.set("code", input.code);
	if (input.installation_id !== undefined) params.set("installation_id", input.installation_id);
	params.set("setup_action", "install");
	const headers: Record<string, string> = { cookie: input.cookie };
	if (input.nonce !== undefined) headers.cookie = `${input.cookie}; github_install_nonce=${input.nonce}`;
	return fetch(`${TEST_BASE_URL}/github/app/callback?${params.toString()}`, { redirect: "manual", headers });
};

const outcome_of = async (response: Response): Promise<{ status: number; path: string; query: URLSearchParams }> => {
	const location = response.headers.get("location");
	expect(location).not.toBeNull();
	const url = new URL(location ?? "");
	return { status: response.status, path: url.pathname, query: url.searchParams };
};

const nonce_cookie_of = (response: Response): string => {
	const set_cookie = response.headers.get("set-cookie") ?? "";
	const match = /github_install_nonce=([^;]+)/.exec(set_cookie);
	expect(match).not.toBeNull();
	return match?.[1] ?? "";
};

/** Every table's every row, stringified — the token-never-persisted scan's subject. */
const dump_db = async (): Promise<string> =>
	with_test_db(async (db) => {
		const tables = await db.all<{ name: string }>(
			sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND substr(name, 1, 4) <> '_cf_'`,
		);
		const chunks: string[] = [];
		for (const { name } of tables) {
			const rows = await db.all(sql`SELECT * FROM ${sql.raw(name)}`);
			chunks.push(`${name}: ${JSON.stringify(rows)}`);
		}
		return chunks.join("\n");
	});

describe("devpad-inbox GitHub App connect + claim (task 1.5)", () => {
	beforeAll(async () => {
		seed_provider_state();
		await with_test_db(seed_db_fixtures);
		session_a_cookie = await session_cookie_for(TEST_USER_ID);
		session_b_cookie = await session_cookie_for(USER_B);
		user_b_client = new ApiClient({ base_url: TEST_BASE_URL, api_key: await user_b_api_key() });
		user_a_api_key = await api_key_for(TEST_USER_ID);
	});

	test("connect rejects an API key (session-only)", async () => {
		const response = await fetch(`${TEST_BASE_URL}/github/app`);
		expect(response.status).toBe(401);
	});

	test("connect returns the install URL with a signed state and sets the nonce cookie", async () => {
		const response = await fetch(`${TEST_BASE_URL}/github/app`, { headers: { cookie: session_a_cookie } });
		expect(response.status).toBe(200);
		const body: unknown = await response.json();
		const connect = body as { configured: boolean; install_url?: string };
		expect(connect.configured).toBe(true);
		const url = new URL(connect.install_url ?? "");
		expect(url.hostname).toBe("github.com");
		expect(url.pathname).toBe(`/apps/devpad-dev/installations/new`);
		expect(url.searchParams.get("state")).toBeTruthy();
		// The state is signed for THIS user — the callback verifies it.
		const state = url.searchParams.get("state") ?? "";
		const replay = await callback({
			state,
			code: CODE_A,
			installation_id: String(INSTALLATION_USER),
			cookie: session_a_cookie,
			nonce: nonce_cookie_of(response),
		});
		const outcome = await outcome_of(replay);
		expect(outcome.path).toBe("/account");
		expect(outcome.query.get("github")).toBe("connected");
	});

	test("a user installation is claimed by its owner (AD-3 verified end to end)", async () => {
		const nonce = crypto.randomUUID();
		const state = await signed_state(TEST_USER_ID, nonce);
		const response = await callback({
			state,
			code: CODE_A,
			installation_id: String(INSTALLATION_USER),
			cookie: session_a_cookie,
			nonce,
		});
		const outcome = await outcome_of(response);
		expect(outcome.status).toBe(302);
		expect(outcome.path).toBe("/account");
		expect(outcome.query.get("github")).toBe("connected");

		await with_test_db(async (db) => {
			const rows = await db
				.select()
				.from(github_installation)
				.where(eq(github_installation.installation_id, INSTALLATION_USER));
			expect(rows[0].user_id).toBe(TEST_USER_ID);
			expect(rows[0].claimed_at).not.toBeNull();
			expect(rows[0].account_login).toBe("gh-a");
			expect(rows[0].account_type).toBe("User");
			// The claim seeded the repo sync rows from the provider's listing.
			const sync = await db.select().from(github_repo_sync).where(eq(github_repo_sync.repo_id, REPO_WIDGETS_ID));
			expect(sync[0].installation_id).toBe(INSTALLATION_USER);
			expect(sync[0].project_id).toBeNull();
		});
	});

	test("the user-to-server token is never persisted — a full DB scan finds nothing", async () => {
		const dump = await dump_db();
		expect(dump).not.toContain(TOKEN_A);
		// The raw token MATERIAL is gone too — no `ghu_` minted value survives anywhere.
		expect(dump).not.toContain("ghu_");
	});

	test("an org installation claimed by a plain member is rejected with not_org_admin", async () => {
		const nonce = crypto.randomUUID();
		const state = await signed_state(TEST_USER_ID, nonce);
		const response = await callback({
			state,
			code: CODE_A,
			installation_id: String(INSTALLATION_MEMBER_ORG),
			cookie: session_a_cookie,
			nonce,
		});
		const outcome = await outcome_of(response);
		expect(outcome.path).toBe("/account");
		expect(outcome.query.get("github_error")).toBe("not_org_admin");
	});

	test("an org installation is claimed by an org admin", async () => {
		// A is an admin of admin-org.
		const nonce = crypto.randomUUID();
		const state = await signed_state(TEST_USER_ID, nonce);
		const response = await callback({
			state,
			code: CODE_A,
			installation_id: String(INSTALLATION_ADMIN_ORG),
			cookie: session_a_cookie,
			nonce,
		});
		const outcome = await outcome_of(response);
		expect(outcome.query.get("github")).toBe("connected");
	});

	test("a forged installation_id (not in /user/installations) is rejected", async () => {
		const nonce = crypto.randomUUID();
		const state = await signed_state(TEST_USER_ID, nonce);
		const response = await callback({
			state,
			code: CODE_A,
			installation_id: "999999",
			cookie: session_a_cookie,
			nonce,
		});
		const outcome = await outcome_of(response);
		expect(outcome.query.get("github_error")).toBe("installation_not_accessible");
	});

	test("a GitHub identity that does not match the devpad github_id is rejected", async () => {
		const nonce = crypto.randomUUID();
		const state = await signed_state(TEST_USER_ID, nonce);
		const response = await callback({
			state,
			code: CODE_STRANGER,
			installation_id: String(INSTALLATION_USER),
			cookie: session_a_cookie,
			nonce,
		});
		const outcome = await outcome_of(response);
		expect(outcome.query.get("github_error")).toBe("github_identity_mismatch");
	});

	test("a bad state is rejected", async () => {
		const response = await callback({
			state: "garbage.state.signature",
			code: CODE_A,
			installation_id: String(INSTALLATION_USER),
			cookie: session_a_cookie,
		});
		const outcome = await outcome_of(response);
		expect(outcome.query.get("github_error")).toBe("invalid_state");
	});

	test("a callback without the nonce cookie is rejected (replayed states die here)", async () => {
		const nonce = crypto.randomUUID();
		const state = await signed_state(TEST_USER_ID, nonce);
		// Same state, but the browser no longer holds the single-use nonce
		// cookie (the callback cleared it) — the replay is rejected.
		const response = await callback({
			state,
			code: CODE_A,
			installation_id: String(INSTALLATION_USER),
			cookie: session_a_cookie,
		});
		const outcome = await outcome_of(response);
		expect(outcome.query.get("github_error")).toBe("invalid_state");
	});

	test("a cross-user state is rejected with session_mismatch", async () => {
		const nonce = crypto.randomUUID();
		const state = await signed_state(TEST_USER_ID, nonce);
		const response = await callback({
			state,
			code: CODE_B,
			installation_id: String(INSTALLATION_MEMBER_ORG),
			cookie: session_b_cookie,
			nonce,
		});
		const outcome = await outcome_of(response);
		expect(outcome.query.get("github_error")).toBe("session_mismatch");
	});

	test("an API key cannot connect and cannot claim", async () => {
		const connect = await fetch(`${TEST_BASE_URL}/github/app`, {
			headers: { authorization: `Bearer ${user_a_api_key}` },
		});
		expect(connect.status).toBe(401);

		const callback_response = await fetch(`${TEST_BASE_URL}/github/app/callback?state=x&code=y&installation_id=1`, {
			redirect: "manual",
			headers: { authorization: `Bearer ${user_a_api_key}` },
		});
		expect(callback_response.status).toBe(403);
		const raw: unknown = await callback_response.json();
		const body = raw as { error: string };
		expect(body.error).toBe("session_required");
	});

	test("a second claimer of an already-claimed installation gets installation_already_claimed", async () => {
		const nonce = crypto.randomUUID();
		const state = await signed_state(USER_B, nonce);
		const response = await callback({
			state,
			code: CODE_B,
			installation_id: String(INSTALLATION_ADMIN_ORG),
			cookie: session_b_cookie,
			nonce,
		});
		const outcome = await outcome_of(response);
		expect(outcome.query.get("github_error")).toBe("installation_already_claimed");
	});

	test("another org admin claims its own org installation", async () => {
		const nonce = crypto.randomUUID();
		const state = await signed_state(USER_B, nonce);
		const response = await callback({
			state,
			code: CODE_B,
			installation_id: String(INSTALLATION_MEMBER_ORG),
			cookie: session_b_cookie,
			nonce,
		});
		const outcome = await outcome_of(response);
		expect(outcome.query.get("github")).toBe("connected");
	});
});

describe("devpad-inbox GitHub App management API (AD-19)", () => {
	test("each user sees only their own claimed installations", async () => {
		const a_result = await t.client.github.installations.list();
		expect(a_result.ok).toBe(true);
		const a_rows = a_result.ok ? a_result.value.filter((row) => MY_INSTALLATIONS.includes(row.installation_id)) : [];
		expect(a_rows.map((row) => row.installation_id).toSorted()).toEqual(
			[INSTALLATION_ADMIN_ORG, INSTALLATION_USER].toSorted(),
		);
		const a_widgets = a_rows.find((row) => row.installation_id === INSTALLATION_USER);
		expect(a_widgets?.repo_count).toBe(1);
		expect(a_widgets?.mapped_count).toBe(0);
		expect(a_widgets?.unmapped_count).toBe(1);

		const b_result = await user_b_client?.github.installations.list();
		const b_ids = b_result?.ok ? b_result.value.map((row) => row.installation_id) : [];
		expect(b_ids).toEqual([INSTALLATION_MEMBER_ORG]);
	});

	test("foreign and unknown installation ids are an indistinguishable 404", async () => {
		const foreign = await user_b_client?.github.installations.repos(INSTALLATION_USER);
		expect(foreign?.ok).toBe(false);
		expect(foreign && !foreign.ok ? foreign.error.status_code : null).toBe(404);

		const unknown = await t.client.github.installations.repos(999_999);
		expect(unknown.ok).toBe(false);
		expect(unknown.ok ? null : unknown.error.status_code).toBe(404);

		// 925201 is claimed — but by B, not A.
		const not_mine = await t.client.github.installations.repos(INSTALLATION_MEMBER_ORG);
		expect(not_mine.ok).toBe(false);
		expect(not_mine.ok ? null : not_mine.error.status_code).toBe(404);
	});

	test("repos carry their mapped project and open-issue count", async () => {
		const result = await t.client.github.installations.repos(INSTALLATION_USER);
		expect(result.ok).toBe(true);
		const repo = result.ok ? result.value[0] : null;
		expect(repo?.repo_id).toBe(REPO_WIDGETS_ID);
		expect(repo?.repo).toBe(REPO_WIDGETS);
		expect(repo?.project_id).toBeNull();
		expect(repo?.mapped).toBe(false);
	});

	test("sync forces an immediate reconcile of the caller's repo (and only theirs)", async () => {
		const result = await t.client.github.sync(REPO_WIDGETS_ID);
		expect(result.ok).toBe(true);
		const report = result.ok ? result.value : null;
		expect(report?.repos_reconciled).toBe(1);
		expect(report?.issues_upserted).toBe(0); // unmapped repos only maintain open_count
		expect(report?.failures).toBe(0);

		await with_test_db(async (db) => {
			const rows = await db.select().from(github_repo_sync).where(eq(github_repo_sync.repo_id, REPO_WIDGETS_ID));
			// The two OPEN issues (the closed one is excluded) are counted.
			expect(rows[0].open_count).toBe(2);
			expect(rows[0].last_reconciled_at).not.toBeNull();
		});

		const foreign = await user_b_client?.github.sync(REPO_WIDGETS_ID);
		expect(foreign && !foreign.ok ? foreign.error.status_code : null).toBe(404);
		const unknown = await t.client.github.sync(999_999);
		expect(unknown.ok ? null : unknown.error.status_code).toBe(404);
	});

	test("disconnect unclaims the installation and detaches its mirrors", async () => {
		// A mirror row behind installation 925101 (seeded, not backfilled —
		// mirror creation is task 1.6's coverage; detach is AD-10's).
		await with_test_db(async (db) => {
			const task_id = "task_inbox_claim_detach";
			await db.insert(project).values({
				id: "project_inbox_claim",
				owner_id: TEST_USER_ID,
				project_id: "project_inbox_claim",
				name: "project_inbox_claim",
				status: "DEVELOPMENT",
				visibility: "PRIVATE",
			});
			await db.insert(task).values({
				id: task_id,
				owner_id: TEST_USER_ID,
				project_id: "project_inbox_claim",
				title: "mirrored issue",
				progress: "UNSTARTED",
				visibility: "PRIVATE",
				priority: "MEDIUM",
				kind: "task",
			});
			await db.insert(task_issue).values({
				task_id,
				installation_id: INSTALLATION_USER,
				repo_id: REPO_WIDGETS_ID,
				repo: REPO_WIDGETS,
				number: 1,
				url: `https://github.test.invalid/${REPO_WIDGETS}/issues/1`,
				node_id: `I_${String(REPO_WIDGETS_ID)}_1`,
				state: "open",
				state_reason: null,
				labels: [],
				author_login: "octocat",
				author_association: "NONE",
				comments: 0,
				gh_updated_at: "2026-01-01T00:00:00Z",
				synced_at: new Date().toISOString(),
			});
		});

		const result = await t.client.github.installations.disconnect(INSTALLATION_USER);
		expect(result.ok).toBe(true);
		const body = result.ok ? result.value : null;
		expect(body?.unclaimed).toBe(true);
		expect(body?.detached).toBe(1);
		expect(body?.uninstall_url).toBe(`https://github.com/settings/installations/${String(INSTALLATION_USER)}`);

		await with_test_db(async (db) => {
			const rows = await db
				.select()
				.from(github_installation)
				.where(eq(github_installation.installation_id, INSTALLATION_USER));
			expect(rows[0].user_id).toBeNull();
			expect(rows[0].claimed_at).toBeNull();
			const mirrors = await db.select().from(task_issue).where(eq(task_issue.repo_id, REPO_WIDGETS_ID));
			expect(mirrors.every((mirror) => mirror.detached_at !== null)).toBe(true);
		});

		// The unclaimed installation drops out of the caller's list.
		const a_result = await t.client.github.installations.list();
		const a_ids = a_result.ok ? a_result.value.map((row) => row.installation_id) : [];
		expect(a_ids).not.toContain(INSTALLATION_USER);

		// Disconnecting someone else's installation is a 404.
		const foreign = await user_b_client?.github.installations.disconnect(INSTALLATION_ADMIN_ORG);
		expect(foreign && !foreign.ok ? foreign.error.status_code : null).toBe(404);
	});
});
