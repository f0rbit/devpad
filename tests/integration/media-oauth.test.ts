import { beforeAll, describe, expect, test } from "bun:test";
import { session, user } from "@devpad/schema/database/schema";
import { accounts, profiles } from "@devpad/schema/media";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { sign_oauth_state } from "../../packages/worker/src/routes/v1/media/oauth-helpers.js";
import type { MediaOAuthPlatform } from "../../packages/worker/src/routes/v1/media/oauth-provider.js";
import { setupIntegration } from "../shared/base-integration-test";
import { with_test_db } from "../shared/test-db";
import { createUserSessionCookie, TEST_USER_ID } from "../shared/test-utils";
import {
	MEDIA_OAUTH_FAILING_CODE,
	MEDIA_OAUTH_FAKE_USERS,
	MEDIA_OAUTH_TEST_ENCRYPTION_KEY,
	TEST_BASE_URL,
} from "./setup";

const t = setupIntegration();
const ORIGIN = new URL(TEST_BASE_URL).origin;
const PLATFORMS_URL = `${ORIGIN}/api/auth/platforms`;
const NONCE_COOKIE = "media_oauth_nonce";
const OTHER_USER_ID = "media-oauth-other-user";
const MEDIA_DEV_ORIGIN = "http://localhost:3003";

const unique = (label: string): string => `${label}-${String(Date.now())}-${Math.random().toString(36).slice(2, 8)}`;

const seed_profile = (owner: string): Promise<string> =>
	with_test_db(async (db) => {
		const id = unique("media-oauth-profile");
		const now = new Date().toISOString();
		await db.insert(profiles).values({ id, user_id: owner, slug: id, name: id, created_at: now, updated_at: now });
		return id;
	});

const seed_other_user_session = (): Promise<string> =>
	with_test_db(async (db) => {
		await db
			.insert(user)
			.values({ id: OTHER_USER_ID, github_id: 9_090_909, name: "other", email: "other@test.invalid" })
			.onConflictDoNothing();
		const id = crypto.randomUUID();
		await db.insert(session).values({
			id,
			userId: OTHER_USER_ID,
			expiresAt: Math.floor(Date.now() / 1000) + 60 * 60,
			access_token: "other-access-token",
		});
		return `auth_session=${id}`;
	});

const accounts_on = (profile_id: string) =>
	with_test_db((db) => db.select().from(accounts).where(eq(accounts.profile_id, profile_id)));

const get = (url: string, cookies: string[] = [], headers: Record<string, string> = {}): Promise<Response> =>
	fetch(url, {
		redirect: "manual",
		headers: cookies.length > 0 ? { ...headers, Cookie: cookies.join("; ") } : headers,
	});

const nonce_from = (response: Response): string | null => {
	const set_cookie = response.headers.getSetCookie().find((c) => c.startsWith(`${NONCE_COOKIE}=`));
	if (set_cookie === undefined) return null;
	return set_cookie.slice(NONCE_COOKIE.length + 1).split(";")[0] ?? null;
};

type Started = { state: string; nonce: string; authorize: URL };

const start_connect = async (platform: MediaOAuthPlatform, profile_id: string, cookie: string): Promise<Started> => {
	const response = await get(`${PLATFORMS_URL}/${platform}?profile_id=${profile_id}`, [cookie]);
	expect(response.status).toBe(302);
	const authorize = new URL(response.headers.get("location") ?? "");
	const state = authorize.searchParams.get("state");
	const nonce = nonce_from(response);
	expect(state).not.toBeNull();
	expect(nonce).not.toBeNull();
	return { state: state ?? "", nonce: nonce ?? "", authorize };
};

const callback = (platform: MediaOAuthPlatform, state: string, cookies: string[], code = "good-code") =>
	get(`${PLATFORMS_URL}/${platform}/callback?code=${code}&state=${encodeURIComponent(state)}`, cookies);

const mint_state = async (overrides: {
	user_id: string;
	profile_id: string;
	nonce: string;
	exp: number;
	key?: string;
}): Promise<string> => {
	const signed = await sign_oauth_state(overrides.key ?? MEDIA_OAUTH_TEST_ENCRYPTION_KEY, {
		user_id: overrides.user_id,
		profile_id: overrides.profile_id,
		platform: "github",
		nonce: overrides.nonce,
		exp: overrides.exp,
	});
	expect(signed.ok).toBe(true);
	return signed.ok ? signed.value : "";
};

const rejection_schema = z.object({ error: z.string(), reason: z.string() });
const reason_of = async (response: Response): Promise<string> => rejection_schema.parse(await response.json()).reason;

const in_ten_minutes = (): number => Math.floor(Date.now() / 1000) + 600;

describe("media OAuth connect", () => {
	let owner_cookie = "";
	let other_cookie = "";

	beforeAll(async () => {
		owner_cookie = await createUserSessionCookie();
		other_cookie = await seed_other_user_session();
	});

	test("connect start requires a browser session: ?key= and Bearer API keys get 401", async () => {
		const profile_id = await seed_profile(TEST_USER_ID);
		const key = t.client.getApiKey();
		const by_query = await get(`${PLATFORMS_URL}/github?key=${key}&profile_id=${profile_id}`);
		expect(by_query.status).toBe(401);
		const by_bearer = await get(`${PLATFORMS_URL}/github?profile_id=${profile_id}`, [], {
			Authorization: `Bearer ${key}`,
		});
		expect(by_bearer.status).toBe(401);
		const anonymous = await get(`${PLATFORMS_URL}/github?profile_id=${profile_id}`);
		expect(anonymous.status).toBe(401);
	});

	test("connect start refuses a profile the session user does not own", async () => {
		const foreign = await seed_profile(OTHER_USER_ID);
		const response = await get(`${PLATFORMS_URL}/github?profile_id=${foreign}`, [owner_cookie]);
		expect(response.status).toBe(302);
		expect(response.headers.get("location")).toContain("error=github_invalid_profile");
		expect(nonce_from(response)).toBeNull();
	});

	test("github connect sends the api_url media redirect_uri and sets an HttpOnly nonce cookie", async () => {
		const profile_id = await seed_profile(TEST_USER_ID);
		const response = await get(`${PLATFORMS_URL}/github?profile_id=${profile_id}`, [owner_cookie]);
		const authorize = new URL(response.headers.get("location") ?? "");
		expect(authorize.origin).toBe("https://github.com");
		expect(authorize.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/api/auth/platforms/github/callback`);
		const set_cookie = response.headers.getSetCookie().find((c) => c.startsWith(`${NONCE_COOKIE}=`)) ?? "";
		expect(set_cookie).toContain("HttpOnly");
		expect(set_cookie).toContain("Path=/api/auth/platforms");
		expect(set_cookie).toContain("SameSite=Lax");
		expect(set_cookie).toContain("Max-Age=600");
		expect(set_cookie).not.toContain("Domain=");
	});

	test("happy path writes exactly one encrypted account on the state's profile", async () => {
		const profile_id = await seed_profile(TEST_USER_ID);
		const started = await start_connect("github", profile_id, owner_cookie);
		const response = await callback("github", started.state, [owner_cookie, `${NONCE_COOKIE}=${started.nonce}`]);
		expect(response.status).toBe(302);
		// The media app (loopback dev origin), never the main frontend — prod/staging hosts are pinned in oauth-redirect-uris.test.ts.
		expect(response.headers.get("location")).toBe(
			`${MEDIA_DEV_ORIGIN}/connections?profile=${profile_id}&success=github`,
		);
		const cleared = response.headers.getSetCookie().find((c) => c.startsWith(`${NONCE_COOKIE}=`)) ?? "";
		expect(cleared).toContain("Max-Age=0");

		const rows = await accounts_on(profile_id);
		expect(rows).toHaveLength(1);
		const [row] = rows;
		expect(row.platform).toBe("github");
		expect(row.platform_user_id).toBe(MEDIA_OAUTH_FAKE_USERS.github.id);
		expect(row.platform_username).toBe(MEDIA_OAUTH_FAKE_USERS.github.username);
		expect(row.access_token_encrypted).not.toContain("fake-github-token");
	});

	test("a tampered state is rejected with 400 and no account", async () => {
		const profile_id = await seed_profile(TEST_USER_ID);
		const started = await start_connect("github", profile_id, owner_cookie);
		const [body, signature] = started.state.split(".");
		const flipped = `${body}.${signature.startsWith("A") ? "B" : "A"}${signature.slice(1)}`;
		const forged_key = await mint_state({
			user_id: TEST_USER_ID,
			profile_id,
			nonce: started.nonce,
			exp: in_ten_minutes(),
			key: "not-the-server-key",
		});
		for (const state of [flipped, forged_key, `${body}.`, "bm90LXNpZ25lZA"]) {
			const response = await callback("github", state, [owner_cookie, `${NONCE_COOKIE}=${started.nonce}`]);
			expect(response.status).toBe(400);
		}
		expect(await accounts_on(profile_id)).toHaveLength(0);
	});

	test("an expired state is rejected with 400 and no account", async () => {
		const profile_id = await seed_profile(TEST_USER_ID);
		const nonce = crypto.randomUUID();
		const state = await mint_state({
			user_id: TEST_USER_ID,
			profile_id,
			nonce,
			exp: Math.floor(Date.now() / 1000) - 1,
		});
		const response = await callback("github", state, [owner_cookie, `${NONCE_COOKIE}=${nonce}`]);
		expect(response.status).toBe(400);
		expect(await reason_of(response)).toBe("expired");
		expect(await accounts_on(profile_id)).toHaveLength(0);
	});

	test("a missing or mismatched nonce cookie is rejected with 400 and no account", async () => {
		const profile_id = await seed_profile(TEST_USER_ID);
		const started = await start_connect("github", profile_id, owner_cookie);
		const missing = await callback("github", started.state, [owner_cookie]);
		expect(missing.status).toBe(400);
		expect(await reason_of(missing)).toBe("missing_nonce");
		const wrong = await callback("github", started.state, [owner_cookie, `${NONCE_COOKIE}=${crypto.randomUUID()}`]);
		expect(wrong.status).toBe(400);
		expect(await reason_of(wrong)).toBe("nonce_mismatch");
		expect(await accounts_on(profile_id)).toHaveLength(0);
	});

	test("a state replayed on another platform's callback is rejected", async () => {
		const profile_id = await seed_profile(TEST_USER_ID);
		const started = await start_connect("github", profile_id, owner_cookie);
		const response = await callback("reddit", started.state, [owner_cookie, `${NONCE_COOKIE}=${started.nonce}`]);
		expect(response.status).toBe(400);
		expect(await accounts_on(profile_id)).toHaveLength(0);
	});

	test("a different session (or none) cannot complete another user's state: 403, no account", async () => {
		const profile_id = await seed_profile(TEST_USER_ID);
		const started = await start_connect("github", profile_id, owner_cookie);
		const nonce = `${NONCE_COOKIE}=${started.nonce}`;
		const cross_user = await callback("github", started.state, [other_cookie, nonce]);
		expect(cross_user.status).toBe(403);
		const no_session = await callback("github", started.state, [nonce]);
		expect(no_session.status).toBe(403);
		expect(await accounts_on(profile_id)).toHaveLength(0);
	});

	test("a validly signed state for a profile the session user does not own is 403", async () => {
		const foreign = await seed_profile(OTHER_USER_ID);
		const nonce = crypto.randomUUID();
		const state = await mint_state({ user_id: TEST_USER_ID, profile_id: foreign, nonce, exp: in_ten_minutes() });
		const response = await callback("github", state, [owner_cookie, `${NONCE_COOKIE}=${nonce}`]);
		expect(response.status).toBe(403);
		expect(await accounts_on(foreign)).toHaveLength(0);
	});

	test("a failed token exchange redirects with token_failed and writes nothing", async () => {
		const profile_id = await seed_profile(TEST_USER_ID);
		const started = await start_connect("github", profile_id, owner_cookie);
		const response = await callback(
			"github",
			started.state,
			[owner_cookie, `${NONCE_COOKIE}=${started.nonce}`],
			MEDIA_OAUTH_FAILING_CODE,
		);
		expect(response.status).toBe(302);
		expect(response.headers.get("location")).toBe(
			`${MEDIA_DEV_ORIGIN}/connections?profile=${profile_id}&error=github_token_failed`,
		);
		expect(await accounts_on(profile_id)).toHaveLength(0);
	});

	test("reddit and twitter still round-trip on the signed state (regression)", async () => {
		for (const platform of ["reddit", "twitter"] as const) {
			const profile_id = await seed_profile(TEST_USER_ID);
			const started = await start_connect(platform, profile_id, owner_cookie);
			expect(started.authorize.searchParams.get("redirect_uri")).toBe(
				`${ORIGIN}/api/auth/platforms/${platform}/callback`,
			);
			const response = await callback(platform, started.state, [owner_cookie, `${NONCE_COOKIE}=${started.nonce}`]);
			expect(response.status).toBe(302);
			expect(response.headers.get("location")).toContain(`success=${platform}`);
			const rows = await accounts_on(profile_id);
			expect(rows).toHaveLength(1);
			expect(rows[0].platform_user_id).toBe(MEDIA_OAUTH_FAKE_USERS[platform].id);
		}
	});

	test("login sends the explicit api_url login redirect_uri", async () => {
		const response = await get(`${ORIGIN}/api/auth/login`);
		expect(response.status).toBe(302);
		const authorize = new URL(response.headers.get("location") ?? "");
		expect(authorize.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/api/auth/callback/github`);
	});
});
