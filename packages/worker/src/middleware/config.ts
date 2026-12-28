import { createMiddleware } from "hono/factory";
import type { AppConfig, AppContext, OAuthSecrets } from "../bindings.js";
import { github_app_setting, validate_env } from "../env-schema.js";

export const configMiddleware = createMiddleware<AppContext>(async (c, next) => {
	const env = c.env;

	// phase 3 (task 3.1a) — degrade visibly, never silently: a missing or
	// malformed required binding is logged by NAME (never value) on every
	// request it affects, and surfaces aggregate in the unauthenticated
	// `/health` response (`config_ok` / `missing`).
	const check = validate_env(env);
	if (!check.ok) c.get("log")?.warning("worker env validation failed", { missing: check.missing });

	const config: AppConfig = {
		environment: env.ENVIRONMENT,
		api_url: env.API_URL,
		frontend_url: env.FRONTEND_URL,
		jwt_secret: env.JWT_SECRET,
		encryption_key: env.ENCRYPTION_KEY,
		pulse_api_base: env.PULSE_API_BASE,
		pulse_internal_key: env.PULSE_INTERNAL_KEY,
		pulse_devpad_ingest_key: env.PULSE_DEVPAD_INGEST_KEY,
		devpad_project_id: env.DEVPAD_PROJECT_ID,
		git_sha: env.GIT_SHA,
		pipelines_api_base: env.PIPELINES_API_BASE,
		pipelines_token: env.PIPELINES_TOKEN,
		pipelines_operator_ids: env.PIPELINES_OPERATOR_IDS,
		// devpad-inbox (task 1.2, AD-2) — `not_configured` when the App
		// credential set is absent; a partial set in either environment
		// already failed `validate_env` above, so this degrades visibly
		// either way. The mirror cap rides inside the configured variant.
		github_app: github_app_setting(env),
	};

	const oauth_secrets: OAuthSecrets = {
		github_client_id: env.GITHUB_CLIENT_ID,
		github_client_secret: env.GITHUB_CLIENT_SECRET,
		reddit_client_id: env.REDDIT_CLIENT_ID,
		reddit_client_secret: env.REDDIT_CLIENT_SECRET,
		twitter_client_id: env.TWITTER_CLIENT_ID,
		twitter_client_secret: env.TWITTER_CLIENT_SECRET,
	};

	c.set("config", config);
	c.set("oauth_secrets", oauth_secrets);

	return next();
});
