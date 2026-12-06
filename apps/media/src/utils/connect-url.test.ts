import { describe, expect, it } from "bun:test";
import { connectUrl, MEDIA_CONNECT_PATH } from "./connect-url";
import { apiUrls } from "./client";

/**
 * The mount lives in `packages/worker/src/index.ts`
 * (`app.route("/api/auth/platforms", mediaAuthRoutes)`) — the builder's path
 * prefix must always equal it, or every "Connect" button 404s in prod.
 */
const WORKER_MOUNT = "/api/auth/platforms";

describe("connectUrl", () => {
	it("path prefix equals the worker route mount", () => {
		expect(MEDIA_CONNECT_PATH).toBe(WORKER_MOUNT);
		expect(connectUrl("github", "p1", "https://api.test.invalid")).toMatch(
			/^https:\/\/api\.test\.invalid\/api\/auth\/platforms\//,
		);
	});

	it("builds <host><mount>/<platform>?profile_id=…", () => {
		expect(connectUrl("github", "prof_123", "https://devpad.tools")).toBe(
			"https://devpad.tools/api/auth/platforms/github?profile_id=prof_123",
		);
		expect(connectUrl("twitter", "prof_123", "https://staging.devpad.tools")).toBe(
			"https://staging.devpad.tools/api/auth/platforms/twitter?profile_id=prof_123",
		);
	});

	it("encodes the profile_id as a query value", () => {
		expect(connectUrl("github", "a b&c=d/e", "https://devpad.tools")).toBe(
			"https://devpad.tools/api/auth/platforms/github?profile_id=a%20b%26c%3Dd%2Fe",
		);
	});

	it("tolerates a trailing slash on the host", () => {
		expect(connectUrl("github", "p", "https://devpad.tools/")).toBe(
			"https://devpad.tools/api/auth/platforms/github?profile_id=p",
		);
	});
});

describe("apiUrls.connect", () => {
	it("delegates to connectUrl and defaults the host to the client API host", () => {
		const url = apiUrls.connect("github", "p9", "https://api-from-ssr.test.invalid");
		expect(url).toBe("https://api-from-ssr.test.invalid/api/auth/platforms/github?profile_id=p9");
		expect(apiUrls.connect("twitter", "p9")).toBe(`${apiUrls.host}/api/auth/platforms/twitter?profile_id=p9`);
	});
});
