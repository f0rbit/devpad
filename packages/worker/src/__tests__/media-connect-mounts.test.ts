import { describe, expect, it } from "bun:test";
import { z } from "zod";
import { authRoutes } from "../routes/v1/media/auth.js";
import { OAUTH_NONCE_COOKIE_PATH } from "../routes/v1/media/oauth-helpers.js";

const unauthorized_body = z.object({ error: z.literal("unauthorized") });

/**
 * Regression guard for the media connect buttons: the media UI builds its
 * connect URLs at `<api origin>/api/auth/platforms/<platform>` (see
 * `apps/media/src/utils/connect-url.ts`), so every platform the UI can
 * connect must resolve to a MOUNTED route under that prefix. A mounted
 * connect route answers 401 `unauthorized` without a browser session (the
 * `begin_connect` guard) — never 404.
 */

const OAUTH_PLATFORMS = ["github", "reddit", "twitter"] as const;

describe("media connect routes are mounted", () => {
	it("the nonce cookie path equals the route mount prefix", () => {
		expect(OAUTH_NONCE_COOKIE_PATH).toBe("/api/auth/platforms");
	});

	for (const platform of OAUTH_PLATFORMS) {
		it(`${platform} connect start resolves under /api/auth/platforms (401, not 404)`, async () => {
			const response = await authRoutes.request(`/${platform}?profile_id=prof`);
			expect(response.status).toBe(401);
			expect(unauthorized_body.parse(await response.json()).error).toBe("unauthorized");
		});
	}

	it("an unmounted platform path under the same prefix 404s", async () => {
		const response = await authRoutes.request("/youtube?profile_id=prof");
		expect(response.status).toBe(404);
	});
});
