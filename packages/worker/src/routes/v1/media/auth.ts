import type { AppContext as MediaAppContext } from "@devpad/core/services/media";
import { credential, token } from "@devpad/core/services/media";
import { Hono } from "hono";
import type { AppContext } from "../../../bindings.js";
import {
	begin_connect,
	createOAuthCallback,
	issue_oauth_state,
	type MediaOAuthState,
	media_redirect_uri,
	type OAuthCallbackConfig,
	type PlatformSecrets,
	redirectWithError,
} from "./oauth-helpers.js";

const resolveRedditSecrets = async (
	ctx: MediaAppContext,
	state: MediaOAuthState,
	env_secrets: PlatformSecrets,
): Promise<PlatformSecrets> => {
	if (!state.byo) return env_secrets;
	const byo_result = await credential.get(ctx, state.profile_id, "reddit");
	if (!byo_result.ok || !byo_result.value) return { clientId: undefined, clientSecret: undefined };
	return { clientId: byo_result.value.clientId, clientSecret: byo_result.value.clientSecret };
};

const onRedditSuccess = async (ctx: MediaAppContext, state: MediaOAuthState): Promise<void> => {
	if (state.byo) {
		await credential.verify(ctx, state.profile_id, "reddit");
	}
};

const redditOAuthConfig: OAuthCallbackConfig = {
	platform: "reddit",
	getSecrets: (secrets) => ({ clientId: secrets.reddit_client_id, clientSecret: secrets.reddit_client_secret }),
	resolveSecrets: resolveRedditSecrets,
	onSuccess: onRedditSuccess,
};

const twitterOAuthConfig: OAuthCallbackConfig = {
	platform: "twitter",
	getSecrets: (secrets) => ({ clientId: secrets.twitter_client_id, clientSecret: secrets.twitter_client_secret }),
	requires_code_verifier: true,
};

export const githubOAuthConfig: OAuthCallbackConfig = {
	platform: "github",
	getSecrets: (secrets) => ({ clientId: secrets.github_client_id, clientSecret: secrets.github_client_secret }),
};

const base64UrlEncode = (buffer: Uint8Array): string => {
	return btoa(String.fromCharCode(...buffer))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
};

const generateCodeVerifier = (): string => {
	const array = new Uint8Array(32);
	crypto.getRandomValues(array);
	return base64UrlEncode(array);
};

const generateCodeChallenge = async (verifier: string): Promise<string> => {
	const encoder = new TextEncoder();
	const data = encoder.encode(verifier);
	const hash = await crypto.subtle.digest("SHA-256", data);
	return base64UrlEncode(new Uint8Array(hash));
};

export const authRoutes = new Hono<AppContext>();

authRoutes.get("/reddit", async (c) => {
	const start = await begin_connect(c, "reddit");
	if (!start.ok) return start.error;

	const byo_result = await credential.get(start.value.ctx, start.value.profile_id, "reddit");
	const byo_credentials = byo_result.ok ? byo_result.value : null;
	const client_id = byo_credentials?.clientId ?? c.get("oauth_secrets").reddit_client_id;

	if (!client_id) {
		return redirectWithError(c, "reddit", "no_credentials", start.value.profile_slug);
	}

	const state = await issue_oauth_state(c, "reddit", start.value, { byo: !!byo_credentials });
	if (!state.ok) return state.error;

	const auth_url = new URL("https://www.reddit.com/api/v1/authorize");
	auth_url.searchParams.set("client_id", client_id);
	auth_url.searchParams.set("response_type", "code");
	auth_url.searchParams.set("state", state.value);
	auth_url.searchParams.set("redirect_uri", media_redirect_uri(c.get("config").api_url, "reddit"));
	auth_url.searchParams.set("duration", "permanent");
	auth_url.searchParams.set("scope", "identity,history,read");

	return c.redirect(auth_url.toString());
});

authRoutes.get("/reddit/callback", createOAuthCallback(redditOAuthConfig));

authRoutes.get("/twitter", async (c) => {
	const start = await begin_connect(c, "twitter");
	if (!start.ok) return start.error;

	const client_id = c.get("oauth_secrets").twitter_client_id;
	if (!client_id) {
		return c.json({ error: "Twitter OAuth not configured" }, 500);
	}

	const code_verifier = generateCodeVerifier();
	const code_challenge = await generateCodeChallenge(code_verifier);
	const state = await issue_oauth_state(c, "twitter", start.value, { code_verifier });
	if (!state.ok) return state.error;

	const auth_url = new URL("https://twitter.com/i/oauth2/authorize");
	auth_url.searchParams.set("client_id", client_id);
	auth_url.searchParams.set("response_type", "code");
	auth_url.searchParams.set("state", state.value);
	auth_url.searchParams.set("redirect_uri", media_redirect_uri(c.get("config").api_url, "twitter"));
	auth_url.searchParams.set("scope", "tweet.read users.read offline.access");
	auth_url.searchParams.set("code_challenge", code_challenge);
	auth_url.searchParams.set("code_challenge_method", "S256");

	return c.redirect(auth_url.toString());
});

authRoutes.get("/twitter/callback", createOAuthCallback(twitterOAuthConfig));

authRoutes.get("/github", async (c) => {
	const start = await begin_connect(c, "github");
	if (!start.ok) return start.error;

	const client_id = c.get("oauth_secrets").github_client_id;
	if (!client_id) {
		return c.json({ error: "GitHub OAuth not configured" }, 500);
	}

	const state = await issue_oauth_state(c, "github", start.value);
	if (!state.ok) return state.error;

	const auth_url = new URL("https://github.com/login/oauth/authorize");
	auth_url.searchParams.set("client_id", client_id);
	auth_url.searchParams.set("scope", "read:user repo");
	auth_url.searchParams.set("state", state.value);
	auth_url.searchParams.set("redirect_uri", media_redirect_uri(c.get("config").api_url, "github"));

	return c.redirect(auth_url.toString());
});

authRoutes.get("/github/callback", createOAuthCallback(githubOAuthConfig));

export { token };
