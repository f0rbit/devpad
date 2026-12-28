import { Database } from "bun:sqlite";
import type { GitHubAppProvider } from "@devpad/core/services/github/app-provider";
import { createContext as createBlogContext } from "@devpad/core/services/blog";
import { InMemoryDispatcher, NoopActionExecutor, process_task_event } from "@devpad/core/services/hooks";
import { createMediaContext, defaultProviderFactory } from "@devpad/core/services/media";
import { GitHubProvider } from "@devpad/core/services/media/platforms";
import { create_memory_backend } from "@devpad/schema/blog";
import { createBunDatabase, migrateBunDatabase } from "@devpad/schema/database/bun";
import type { AppConfig, OAuthSecrets } from "./bindings.js";
import { DEFAULT_MIRROR_CREATE_CAP } from "./env-schema.js";
import { dev_session_introspector } from "./lib/session-introspector.js";
import { createApi } from "./index.js";
import type { MediaOAuthProvider } from "./routes/v1/media/oauth-provider.js";

export type BunServerOptions = {
	database_file: string;
	port?: number;
	migration_paths?: string[];
	/** Tests inject the in-memory media OAuth fake here (see `ApiOptions.media_oauth`). */
	media_oauth?: MediaOAuthProvider;
	/** Tests inject the in-memory GitHub App provider fake here (see `ApiOptions.github_app_provider`). */
	github_app_provider?: GitHubAppProvider;
	/** Tests inject a fake GitHub REST `fetch` for media sync (the provider's octokit `request.fetch`). */
	github_fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
};

/** Lifts a plain fetch function to `typeof fetch` (bun's carries `preconnect`) for the octokit seam. */
const as_fetch = (impl: NonNullable<BunServerOptions["github_fetch"]>): typeof fetch =>
	Object.assign((input: string | URL | Request, init?: RequestInit) => impl(input, init), {
		preconnect: fetch.preconnect,
	});

const DEFAULT_MIGRATION_PATHS = [
	"./packages/schema/src/database/drizzle",
	"./packages/schema/dist/database/drizzle",
	"../schema/src/database/drizzle",
	"../schema/dist/database/drizzle",
];

export function migrateBunDb(options: { database_file: string; migration_paths?: string[] }): void {
	const sqlite = new Database(options.database_file);
	const paths = options.migration_paths ?? DEFAULT_MIGRATION_PATHS;

	for (const p of paths) {
		try {
			migrateBunDatabase(sqlite, p);
			sqlite.close();
			return;
		} catch (error) {
			// try next path -- but keep the failure visible; the final failure
			// below throws, and this shows which paths were attempted.
			console.error(`[dev] migration path failed: ${p}:`, error instanceof Error ? error.message : String(error));
		}
	}

	sqlite.close();
	throw new Error("Migrations failed - no valid migration path found");
}

export function createBunApp(options: BunServerOptions) {
	const sqlite = new Database(options.database_file);
	const db = createBunDatabase(sqlite);

	const config: AppConfig = {
		environment: process.env.ENVIRONMENT ?? "development",
		api_url: process.env.API_URL ?? "http://localhost:3001",
		frontend_url: process.env.FRONTEND_URL ?? "http://localhost:4321",
		jwt_secret: process.env.JWT_SECRET ?? "dev-jwt-secret",
		encryption_key: process.env.ENCRYPTION_KEY ?? "dev-encryption-key",
		pipelines_api_base: process.env.PIPELINES_API_BASE,
		pipelines_token: process.env.PIPELINES_TOKEN,
		pipelines_operator_ids: process.env.PIPELINES_OPERATOR_IDS,
		// Stable dev-only fallback (same pattern as jwt_secret/encryption_key
		// above) rather than leaving it unset — deterministic regardless of
		// which integration test file happens to trigger the shared server's
		// one-time startup first.
		github_app: {
			app_id: process.env.GITHUB_APP_ID ?? "dev-app",
			slug: process.env.GITHUB_APP_SLUG ?? "devpad-dev",
			client_id: process.env.GITHUB_APP_CLIENT_ID ?? "dev-client-id",
			private_key: process.env.GITHUB_APP_PRIVATE_KEY ?? "dev-not-a-real-key",
			webhook_secret: process.env.GITHUB_APP_WEBHOOK_SECRET ?? "dev-github-webhook-secret",
			client_secret: process.env.GITHUB_APP_CLIENT_SECRET ?? "dev-client-secret",
			mirror_create_cap_per_repo_hour: DEFAULT_MIRROR_CREATE_CAP,
		},
	};

	const oauth_secrets: OAuthSecrets = {
		github_client_id: process.env.GITHUB_CLIENT_ID ?? "",
		github_client_secret: process.env.GITHUB_CLIENT_SECRET ?? "",
		reddit_client_id: process.env.REDDIT_CLIENT_ID ?? "",
		reddit_client_secret: process.env.REDDIT_CLIENT_SECRET ?? "",
		twitter_client_id: process.env.TWITTER_CLIENT_ID ?? "",
		twitter_client_secret: process.env.TWITTER_CLIENT_SECRET ?? "",
	};

	const blog_context = createBlogContext({
		db,
		backend: create_memory_backend(),
		jwt_secret: config.jwt_secret,
		environment: config.environment,
	});

	const media_context = {
		...createMediaContext({
			db,
			backend: create_memory_backend(),
			providerFactory: defaultProviderFactory,
			encryptionKey: config.encryption_key,
		}),
		...(options.github_fetch ? { gitHubProvider: new GitHubProvider({}, as_fetch(options.github_fetch)) } : {}),
	};

	// v2.4 (task A3.3) — no real Cloudflare Queue in the bun runtime; the
	// consumer runs synchronously so integration tests observe hook
	// deliveries deterministically without polling for a real queue.
	const dispatch = new InMemoryDispatcher(async (message) => {
		const result = await process_task_event(db, { executor: NoopActionExecutor }, message.event_id);
		if (!result.ok) console.error("[dev] hook dispatch failed:", result.error);
	});

	const app = createApi({
		db,
		blogContext: blog_context,
		mediaContext: media_context,
		config,
		oauth_secrets,
		dispatch,
		// v2.4 (task A4.1) — no real R2/D1 corpus bucket in the bun runtime;
		// same pattern as blog/media's memory-backed contexts above.
		docsBackend: create_memory_backend(),
		// phase 3 (task 3.4a) — no `PIPELINES_SESSIONS` binding in the bun
		// runtime; the in-memory introspector is the dev/test Provider. Tests
		// register sessions via the same `dev_session_introspector()` singleton.
		session_introspector: dev_session_introspector(),
		media_oauth: options.media_oauth,
		github_app_provider: options.github_app_provider,
	});

	const fetch = (request: Request) => app.fetch(request);

	return { app, fetch, db };
}

export function startBunServer(options: BunServerOptions): void {
	migrateBunDb(options);
	const { fetch } = createBunApp(options);
	const port = options.port ?? 3001;
	Bun.serve({ port, fetch });
}
