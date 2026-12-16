import { Database as BunSqlite } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { oauth } from "@devpad/core/auth";
import { createContext as createBlogContext } from "@devpad/core/services/blog";
import { InMemoryDispatcher } from "@devpad/core/services/hooks";
import { createMediaContext, defaultProviderFactory } from "@devpad/core/services/media";
import { create_memory_backend } from "@devpad/schema/blog";
import { createBunDatabase, migrateBunDatabase } from "@devpad/schema/database/bun";
import { session, user } from "@devpad/schema/database/schema";
import { profiles } from "@devpad/schema/media";
import { z } from "zod";
import type { AppConfig } from "../bindings.js";
import { createApi } from "../index.js";
import { media_frontend_url } from "../routes/v1/media/oauth-helpers.js";
import { in_memory_media_oauth, token_request } from "../routes/v1/media/oauth-provider.js";

/**
 * Pins the GitHub `redirect_uri`s for login and media connect. Prod's GitHub
 * OAuth App callback is widened to `https://devpad.tools/api/auth`, so BOTH
 * must sit under that prefix and the token exchange must send the identical
 * value; the host always comes from `api_url`.
 */

const ENCRYPTION_KEY = "redirect-uri-test-key";
const SESSION_ID = "redirect-uri-session";
const PROFILE_ID = "redirect-uri-profile";

const build_app = async (api_url: string) => {
	const sqlite = new BunSqlite(":memory:");
	migrateBunDatabase(sqlite);
	const db = createBunDatabase(sqlite);
	await db.insert(user).values({ id: "redirect-user", github_id: 11, name: "redirect", email: "r@test.invalid" });
	await db.insert(session).values({
		id: SESSION_ID,
		userId: "redirect-user",
		expiresAt: Math.floor(Date.now() / 1000) + 3600,
		access_token: "tok",
	});
	const now = new Date().toISOString();
	await db
		.insert(profiles)
		.values({ id: PROFILE_ID, user_id: "redirect-user", slug: "p", name: "p", created_at: now, updated_at: now });

	const config: AppConfig = {
		environment: "production",
		api_url,
		frontend_url: api_url,
		jwt_secret: "jwt",
		encryption_key: ENCRYPTION_KEY,
		github_app: { kind: "not_configured" },
	};
	const media_oauth = in_memory_media_oauth();
	const app = createApi({
		db,
		config,
		oauth_secrets: {
			github_client_id: "gh-id",
			github_client_secret: "gh-secret",
			reddit_client_id: "",
			reddit_client_secret: "",
			twitter_client_id: "",
			twitter_client_secret: "",
		},
		blogContext: createBlogContext({
			db,
			backend: create_memory_backend(),
			jwt_secret: "jwt",
			environment: "production",
		}),
		mediaContext: createMediaContext({
			db,
			backend: create_memory_backend(),
			providerFactory: defaultProviderFactory,
			encryptionKey: ENCRYPTION_KEY,
		}),
		dispatch: new InMemoryDispatcher(async () => {}),
		docsBackend: create_memory_backend(),
		media_oauth,
	});
	return { app, media_oauth };
};

const location_of = (response: Response): URL => new URL(response.headers.get("location") ?? "");

const cookie_value = (response: Response, name: string): string =>
	new RegExp(`(?:^|[,\\s])${name}=([^;,]+)`).exec(response.headers.get("set-cookie") ?? "")?.[1] ?? "";

type App = Awaited<ReturnType<typeof build_app>>["app"];

const login_redirect_uri = async (api_url: string, app_in?: App) => {
	const app = app_in ?? (await build_app(api_url)).app;
	const response = await app.request(`${api_url}/api/auth/login`);
	expect(response.status).toBe(302);
	return { response, redirect_uri: location_of(response).searchParams.get("redirect_uri") };
};

/** Starts a media GitHub connect, then completes it through the fake provider to capture the exchange. */
const media_round_trip = async (api_url: string) => {
	const { app, media_oauth } = await build_app(api_url);
	const session_cookie = `auth_session=${SESSION_ID}`;
	const start = await app.request(`${api_url}/api/auth/platforms/github?profile_id=${PROFILE_ID}`, {
		headers: { Cookie: session_cookie },
	});
	expect(start.status).toBe(302);
	const authorize = location_of(start);
	const state = authorize.searchParams.get("state") ?? "";
	const nonce = cookie_value(start, "media_oauth_nonce");
	const done = await app.request(
		`${api_url}/api/auth/platforms/github/callback?code=abc&state=${encodeURIComponent(state)}`,
		{ headers: { Cookie: `${session_cookie}; media_oauth_nonce=${nonce}` } },
	);
	expect(done.status).toBe(302);
	expect(location_of(done).searchParams.get("success")).toBe("github");
	return {
		callback_location: done.headers.get("location"),
		authorize_redirect_uri: authorize.searchParams.get("redirect_uri"),
		exchanged_redirect_uri: media_oauth.exchanges[0]?.redirect_uri,
	};
};

const login_token_body = z.object({ redirect_uri: z.string(), code: z.string() });

const original_fetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = original_fetch;
});

/** Drives the login callback with a capturing `fetch` (restored after each test) that answers the token exchange 500. */
const login_exchange_redirect_uri = async (api_url: string): Promise<string | null> => {
	const { app } = await build_app(api_url);
	const { response } = await login_redirect_uri(api_url, app);
	const state = location_of(response).searchParams.get("state") ?? "";
	const captured: unknown[] = [];
	const capture: typeof fetch = Object.assign(
		async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = input instanceof Request ? input.url : String(input);
			if (url === "https://github.com/login/oauth/access_token") {
				const body: unknown = JSON.parse(typeof init?.body === "string" ? init.body : "{}");
				captured.push(body);
				return new Response("{}", { status: 500 });
			}
			return original_fetch(input, init);
		},
		{ preconnect: original_fetch.preconnect },
	);
	globalThis.fetch = capture;
	const callback = await app.request(`${api_url}/api/auth/callback/github?code=xyz&state=${state}`, {
		headers: { Cookie: `github_oauth_state=${state}` },
	});
	globalThis.fetch = original_fetch;
	expect(callback.status).toBe(500);
	expect(captured).toHaveLength(1);
	const parsed = login_token_body.safeParse(captured[0]);
	expect(parsed.success).toBe(true);
	return parsed.success ? parsed.data.redirect_uri : null;
};

describe("github redirect_uris", () => {
	it("github_redirect_uris derives both from api_url (trailing slash tolerated)", () => {
		expect(oauth.github_redirect_uris("https://devpad.tools/")).toEqual({
			login: "https://devpad.tools/api/auth/callback/github",
			media: "https://devpad.tools/api/auth/platforms/github/callback",
		});
	});

	describe("production (https://devpad.tools)", () => {
		const api_url = "https://devpad.tools";

		it("login authorize redirect_uri is under the widened /api/auth/ callback", async () => {
			const { redirect_uri } = await login_redirect_uri(api_url);
			expect(redirect_uri?.startsWith("https://devpad.tools/api/auth/")).toBe(true);
			expect(redirect_uri).toBe("https://devpad.tools/api/auth/callback/github");
		});

		it("login token exchange sends the identical redirect_uri", async () => {
			const { redirect_uri } = await login_redirect_uri(api_url);
			expect(await login_exchange_redirect_uri(api_url)).toBe(redirect_uri);
		});

		it("media authorize redirect_uri is under /api/auth/ and the exchange sends the identical value", async () => {
			const { authorize_redirect_uri, exchanged_redirect_uri } = await media_round_trip(api_url);
			expect(authorize_redirect_uri?.startsWith("https://devpad.tools/api/auth/")).toBe(true);
			expect(authorize_redirect_uri).toBe("https://devpad.tools/api/auth/platforms/github/callback");
			expect(exchanged_redirect_uri).toBe(authorize_redirect_uri ?? "");
		});

		it("media callback lands on the MEDIA app's connections page, keeping the profile", async () => {
			const { callback_location } = await media_round_trip(api_url);
			expect(callback_location).toBe("https://media.devpad.tools/connections?profile=p&success=github");
		});

		it("the HTTP provider's GitHub token request carries that redirect_uri on the wire", () => {
			const request = token_request({
				platform: "github",
				code: "c",
				redirect_uri: "https://devpad.tools/api/auth/platforms/github/callback",
				client_id: "id",
				client_secret: "secret",
			});
			expect(request.url).toBe("https://github.com/login/oauth/access_token");
			const body = request.init.body instanceof URLSearchParams ? request.init.body : new URLSearchParams();
			expect(body.get("redirect_uri")).toBe("https://devpad.tools/api/auth/platforms/github/callback");
		});
	});

	describe("staging (https://staging.devpad.tools)", () => {
		const api_url = "https://staging.devpad.tools";

		it("login redirect_uri is exactly the staging login callback, on authorize and exchange", async () => {
			const { redirect_uri } = await login_redirect_uri(api_url);
			expect(redirect_uri).toBe("https://staging.devpad.tools/api/auth/callback/github");
			expect(await login_exchange_redirect_uri(api_url)).toBe("https://staging.devpad.tools/api/auth/callback/github");
		});

		it("media redirect_uri is exactly the staging media callback, on authorize and exchange", async () => {
			const { authorize_redirect_uri, exchanged_redirect_uri } = await media_round_trip(api_url);
			expect(authorize_redirect_uri).toBe("https://staging.devpad.tools/api/auth/platforms/github/callback");
			expect(exchanged_redirect_uri).toBe("https://staging.devpad.tools/api/auth/platforms/github/callback");
		});

		it("media callback lands on the staging MEDIA app's connections page", async () => {
			const { callback_location } = await media_round_trip(api_url);
			expect(callback_location).toBe("https://media.staging.devpad.tools/connections?profile=p&success=github");
		});
	});
});

describe("media_frontend_url", () => {
	it.each([
		["https://devpad.tools", "https://media.devpad.tools"],
		["https://devpad.tools/", "https://media.devpad.tools"],
		["https://staging.devpad.tools", "https://media.staging.devpad.tools"],
		["https://media.devpad.tools", "https://media.devpad.tools"],
		["http://localhost:4321", "http://localhost:3003"],
		["http://127.0.0.1:3000", "http://localhost:3003"],
		["", "http://localhost:3003"],
	])("%s -> %s", (frontend_url, expected) => {
		expect(media_frontend_url(frontend_url)).toBe(expected);
	});
});
