import { err, ok, type Result, try_catch_async } from "@f0rbit/corpus";
import { z } from "zod";

/**
 * The media OAuth token-exchange seam. Production uses `http_media_oauth()`
 * (the platforms' real token + user endpoints); the bun dev/test path injects
 * `in_memory_media_oauth()` through `ApiOptions.media_oauth`, so tests never
 * leave the process (the network guard blocks every real host).
 */
export const MEDIA_OAUTH_PLATFORMS = ["github", "reddit", "twitter"] as const;
export type MediaOAuthPlatform = (typeof MEDIA_OAUTH_PLATFORMS)[number];

export type MediaOAuthTokens = {
	access_token: string;
	refresh_token?: string;
	expires_in?: number;
	token_type: string;
	scope?: string;
};

export type MediaOAuthUser = { id: string; username: string };

export type MediaOAuthProviderError =
	| { kind: "token_exchange_failed"; message: string }
	| { kind: "user_fetch_failed"; message: string };

export type TokenExchangeInput = {
	platform: MediaOAuthPlatform;
	code: string;
	redirect_uri: string;
	client_id: string;
	client_secret: string;
	code_verifier?: string;
};

export type MediaOAuthProvider = {
	exchange_code: (input: TokenExchangeInput) => Promise<Result<MediaOAuthTokens, MediaOAuthProviderError>>;
	fetch_user: (
		platform: MediaOAuthPlatform,
		access_token: string,
	) => Promise<Result<MediaOAuthUser, MediaOAuthProviderError>>;
};

const USER_AGENT = "media-timeline/2.0.0";

const token_response_schema = z.object({
	access_token: z.string().min(1),
	refresh_token: z.string().optional(),
	expires_in: z.number().optional(),
	token_type: z.string().optional(),
	scope: z.string().optional(),
});

export const parse_token_response = (body: unknown): Result<MediaOAuthTokens, MediaOAuthProviderError> => {
	const parsed = token_response_schema.safeParse(body);
	if (!parsed.success) return err({ kind: "token_exchange_failed", message: "Missing access_token in OAuth response" });
	const token_type = parsed.data.token_type ?? "Bearer";
	const normalised = token_type.toLowerCase();
	if (normalised !== "bearer" && normalised !== "mac")
		return err({ kind: "token_exchange_failed", message: `Invalid token_type: expected Bearer, got ${token_type}` });
	return ok({ ...parsed.data, token_type });
};

const basic_auth = (client_id: string, client_secret: string): string =>
	`Basic ${btoa(`${client_id}:${client_secret}`)}`;

export type TokenRequest = { url: string; init: RequestInit };

/** The exact token request each platform receives — exported so tests can pin the wire shape. */
export const token_request = (input: TokenExchangeInput): TokenRequest => {
	if (input.platform === "github")
		return {
			url: "https://github.com/login/oauth/access_token",
			init: {
				method: "POST",
				headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
				body: new URLSearchParams({
					client_id: input.client_id,
					client_secret: input.client_secret,
					code: input.code,
					redirect_uri: input.redirect_uri,
				}),
			},
		};
	if (input.platform === "reddit")
		return {
			url: "https://www.reddit.com/api/v1/access_token",
			init: {
				method: "POST",
				headers: {
					"Content-Type": "application/x-www-form-urlencoded",
					Authorization: basic_auth(input.client_id, input.client_secret),
					"User-Agent": USER_AGENT,
				},
				body: new URLSearchParams({
					grant_type: "authorization_code",
					code: input.code,
					redirect_uri: input.redirect_uri,
				}),
			},
		};
	return {
		url: "https://api.twitter.com/2/oauth2/token",
		init: {
			method: "POST",
			headers: {
				"Content-Type": "application/x-www-form-urlencoded",
				Authorization: basic_auth(input.client_id, input.client_secret),
			},
			body: new URLSearchParams({
				grant_type: "authorization_code",
				code: input.code,
				redirect_uri: input.redirect_uri,
				code_verifier: input.code_verifier ?? "",
			}),
		},
	};
};

const github_user_schema = z.object({ id: z.number(), login: z.string() });
const reddit_user_schema = z.object({ id: z.string(), name: z.string() });
const twitter_user_schema = z.object({ data: z.object({ id: z.string(), username: z.string() }) });

type UserEndpoint = {
	url: string;
	headers: Record<string, string>;
	parse: (body: unknown) => MediaOAuthUser | null;
};

const user_endpoint = (platform: MediaOAuthPlatform, access_token: string): UserEndpoint => {
	const authorization = `Bearer ${access_token}`;
	if (platform === "github")
		return {
			url: "https://api.github.com/user",
			headers: { Authorization: authorization, Accept: "application/json", "User-Agent": USER_AGENT },
			parse: (body) => {
				const parsed = github_user_schema.safeParse(body);
				return parsed.success ? { id: String(parsed.data.id), username: parsed.data.login } : null;
			},
		};
	if (platform === "reddit")
		return {
			url: "https://oauth.reddit.com/api/v1/me",
			headers: { Authorization: authorization, "User-Agent": USER_AGENT },
			parse: (body) => {
				const parsed = reddit_user_schema.safeParse(body);
				return parsed.success ? { id: parsed.data.id, username: parsed.data.name } : null;
			},
		};
	return {
		url: "https://api.twitter.com/2/users/me",
		headers: { Authorization: authorization },
		parse: (body) => {
			const parsed = twitter_user_schema.safeParse(body);
			return parsed.success ? { id: parsed.data.data.id, username: parsed.data.data.username } : null;
		},
	};
};

type FetchImpl = (input: string, init?: RequestInit) => Promise<Response>;

type JsonResponse = { status: number; ok: boolean; body: unknown };

const fetch_json = (fetch_impl: FetchImpl, url: string, init: RequestInit): Promise<Result<JsonResponse, string>> =>
	try_catch_async(
		async () => {
			const response = await fetch_impl(url, init);
			const body: unknown = await response.json();
			return { status: response.status, ok: response.ok, body };
		},
		(e: unknown) => (e instanceof Error ? e.message : String(e)),
	);

export const http_media_oauth = (fetch_impl: FetchImpl = (input, init) => fetch(input, init)): MediaOAuthProvider => ({
	exchange_code: async (input) => {
		const request = token_request(input);
		const response = await fetch_json(fetch_impl, request.url, request.init);
		if (!response.ok) return err({ kind: "token_exchange_failed", message: response.error });
		if (!response.value.ok)
			return err({
				kind: "token_exchange_failed",
				message: `Token exchange failed: HTTP ${String(response.value.status)}`,
			});
		return parse_token_response(response.value.body);
	},
	fetch_user: async (platform, access_token) => {
		const endpoint = user_endpoint(platform, access_token);
		const response = await fetch_json(fetch_impl, endpoint.url, { headers: endpoint.headers });
		if (!response.ok) return err({ kind: "user_fetch_failed", message: response.error });
		if (!response.value.ok)
			return err({ kind: "user_fetch_failed", message: `User fetch failed: ${String(response.value.status)}` });
		const user = endpoint.parse(response.value.body);
		if (!user) return err({ kind: "user_fetch_failed", message: "Malformed user response" });
		return ok(user);
	},
});

const fake_token_prefix = (platform: MediaOAuthPlatform): string => `fake-${platform}-token:`;

export type InMemoryMediaOAuth = MediaOAuthProvider & {
	/** Every exchange the fake received, in order — tests assert on redirect_uri / code_verifier. */
	exchanges: TokenExchangeInput[];
};

/**
 * Offline fake: any code exchanges for `fake-<platform>-token:<code>`, and
 * that token resolves to the platform's configured user. The code `"fail"`
 * fails the exchange, so tests can drive the error path.
 */
export const in_memory_media_oauth = (
	users: Partial<Record<MediaOAuthPlatform, MediaOAuthUser>> = {},
): InMemoryMediaOAuth => {
	const exchanges: TokenExchangeInput[] = [];
	return {
		exchanges,
		exchange_code: async (input) => {
			exchanges.push(input);
			if (input.code === "fail") return err({ kind: "token_exchange_failed", message: "fake exchange rejected" });
			return ok({
				access_token: `${fake_token_prefix(input.platform)}${input.code}`,
				token_type: "bearer",
				scope: "fake",
			});
		},
		fetch_user: async (platform, access_token) => {
			if (!access_token.startsWith(fake_token_prefix(platform)))
				return err({ kind: "user_fetch_failed", message: "fake token not issued for this platform" });
			return ok(users[platform] ?? { id: `fake-${platform}-user`, username: `fake-${platform}` });
		},
	};
};
