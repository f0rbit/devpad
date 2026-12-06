import type { AppContext as MediaAppContext } from "@devpad/core/services/media";
import type { Result } from "@f0rbit/corpus";
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { AppContext } from "../../../bindings.js";
import { handleResult } from "../../../utils/response.js";

export type AuthContext = {
	user_id: string;
	name: string | null;
	email: string | null;
	image_url: string | null;
};

/** What every media route handler reads: the authenticated caller and the media service context. */
export type MediaRequest = {
	auth: AuthContext;
	ctx: MediaAppContext;
};

declare module "hono" {
	// Declaration merging into Hono's variable map is only possible through an interface.
	// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- Hono's ContextVariableMap is an interface; augmentation must merge into it
	interface ContextVariableMap {
		/**
		 * Set by `media_request_guard` on every media route prefix (see
		 * `./index.ts`) and read nowhere else — the guard answers 401/503 before
		 * a handler can run without it.
		 */
		media_request: MediaRequest;
	}
}

/**
 * Resolves the media request once, after `requireAuth` + `media_scope_guard`:
 * 401 without a user, 503 when the media bindings aren't configured (the
 * unified context middleware skips `mediaContext` then). Handlers then read
 * `getAuth`/`getContext`, which are total.
 */
export const media_request_guard = createMiddleware<AppContext>(async (c, next) => {
	const user = c.get("user");
	if (!user) return c.json({ error: "Unauthorized" }, 401);

	const ctx = c.get("mediaContext");
	if (!ctx) {
		c.get("log")?.error("media_context_unavailable", { path: c.req.path });
		return c.json({ error: "media_unavailable" }, 503);
	}

	c.set("media_request", {
		auth: { user_id: user.id, name: user.name, email: null, image_url: null },
		ctx,
	});
	return next();
});

export const getAuth = (c: Context<AppContext>): AuthContext => c.get("media_request").auth;

export const getContext = (c: Context<AppContext>): MediaAppContext => c.get("media_request").ctx;

type MediaError = { kind: string; message?: string } & Record<string, unknown>;

/**
 * `handleResult` plus the media-specific mapping: an upstream platform
 * failure (`api_error`) is a 502, not a 500.
 */
export const handle_media_result = <T, E extends MediaError>(
	c: Context<AppContext>,
	result: Result<T, E>,
	success_status: ContentfulStatusCode = 200,
): Response => {
	if (!result.ok && result.error.kind === "api_error") {
		c.get("log")?.warning("media_upstream_error", { path: c.req.path, message: result.error.message });
		return c.json({ error: "Bad gateway", message: result.error.message ?? "Upstream platform error" }, 502);
	}
	return handleResult(c, result, success_status);
};
