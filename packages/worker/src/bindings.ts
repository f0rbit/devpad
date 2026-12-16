import type { SessionData } from "@devpad/core/auth";
import type { AppContext as BlogAppContext } from "@devpad/core/services/blog";
import type { DispatchProvider } from "@devpad/core/services/hooks";
import type { GitHubAppProvider } from "@devpad/core/services/github/app-provider";
import type { AppContext as MediaAppContext } from "@devpad/core/services/media";
import type { Backend } from "@f0rbit/corpus";
import type { Pulse } from "@f0rbit/pulse-client";
import type { PulseLog } from "./lib/log.js";
import type { ProjectScope } from "./middleware/scope-guard.js";
import type { MediaOAuthProvider } from "./routes/v1/media/oauth-provider.js";
import type { AuthUser, Bindings } from "@devpad/schema/bindings";
import type { Database } from "@devpad/schema/database/types";
import type { z } from "zod";
import type { app_config_schema, oauth_secrets_schema } from "./env-schema.js";

export type { AuthUser };

// Derived from the Zod schemas in `./env-schema.js` — the shape has exactly
// one source (`app_config_schema` / `oauth_secrets_schema` there).
export type AppConfig = z.infer<typeof app_config_schema>;

export type OAuthSecrets = z.infer<typeof oauth_secrets_schema>;

export type AuthChannel = "user" | "api" | "check";

/**
 * phase 3 (task 3.4a) — the service-facing provenance channel. `check`
 * principals can never reach a mutating handler (the check middleware 403s
 * every non-GET/HEAD before routing), so the `"check" → "api"` mapping is
 * unreachable in practice; it exists only so provenance call sites
 * typecheck against the widened union.
 */
export const service_channel = (channel: AuthChannel): "user" | "api" => (channel === "check" ? "api" : channel);

export type AppVariables = {
	db: Database;
	user: AuthUser;
	session: SessionData | null;
	auth_channel: AuthChannel;
	api_key_scope: string | null;
	// v2.4 (task A3.1): non-null only for a project-scoped API key. `null`
	// covers cookie auth AND legacy all-projects keys — both behave exactly
	// as before the scope guard existed.
	api_key_project_id: string | null;
	// phase 3 (task 3.4b): the request's effective project scope — the check
	// principal's allowlisted project ids (resolved from `env-schema.ts`'s
	// allowlist against the local D1), `null` for every other channel.
	// Route-level enforcement reads it via `project_scope_of` (scope-guard).
	project_scope: ProjectScope;
	// Optional: `unifiedContextMiddleware` skips setting these when the
	// required Cloudflare bindings (DB/BLOG_CORPUS_BUCKET/MEDIA_CORPUS_BUCKET)
	// aren't configured — consumers must check for undefined rather than
	// assume these are always populated.
	blogContext?: BlogAppContext;
	mediaContext?: MediaAppContext;
	config: AppConfig;
	oauth_secrets: OAuthSecrets;
	pulse?: Pulse;
	// Optional like `pulse` above: the same middleware wires both up, and test
	// harnesses that don't install it must see `undefined`, not a lying
	// non-optional type -- callers use `c.get("log")?.warning(...)` etc.
	log?: PulseLog;
	// v2.4 (task A3.3/A3.4) — resolved once per request by the drain
	// middleware; route handlers that want an immediate (not just post-commit)
	// hook dispatch attempt — e.g. `/tasks/:id/done`'s `hooks_fired` — read it
	// via `c.get("dispatch")`. Always set by the time a route handler runs.
	dispatch?: DispatchProvider;
	// v2.4 (task A4.1) — injected the same way `dispatch` is for the bun
	// dev/test path (`dev.ts`), which never has real `c.env` bindings. The
	// real Workers runtime falls through to `c.env.DOCS_CORPUS_BUCKET`.
	docsBackend?: Backend;
	// media OAuth token-exchange seam — set only when `ApiOptions.media_oauth`
	// is injected (bun dev/test); the callback falls back to the HTTP
	// implementation (`http_media_oauth()`) when undefined.
	media_oauth?: MediaOAuthProvider;
	// devpad-inbox (task 1.2) — the GitHub App provider seam, injected the
	// same way `media_oauth` is for bun dev/test. Undefined in the real
	// Workers runtime → routes build `http_github_app_provider(...)` from
	// `config.github_app` (or answer 501 `github_app_not_configured`).
	github_app_provider?: GitHubAppProvider;
};

export type AppContext = {
	Bindings: Bindings;
	Variables: AppVariables;
};

export type { Bindings, Database };
