import { describe, expect, test } from "bun:test";
import { err, ok } from "@f0rbit/corpus";
import { Hono } from "hono";
import type { AppContext } from "../bindings.js";
import { media_scope_denial } from "../middleware/media-scope.js";
import { handle_media_result } from "../routes/v1/media/auth-context.js";

const probe_app = (result: Parameters<typeof handle_media_result>[1]): Hono<AppContext> => {
	const app = new Hono<AppContext>();
	app.get("/probe", (c) => handle_media_result(c, result));
	return app;
};

describe("handle_media_result", () => {
	test("an upstream api_error is a 502 carrying its message", async () => {
		const res = await probe_app(err({ kind: "api_error", message: "GitHub is down" })).request("/probe");
		expect(res.status).toBe(502);
		const body: unknown = await res.json();
		expect(body).toEqual({ error: "Bad gateway", message: "GitHub is down" });
	});

	test("other kinds keep the shared mapping", async () => {
		const res = await probe_app(err({ kind: "not_found", message: "no such account" })).request("/probe");
		expect(res.status).toBe(404);
	});

	test("success passes through", async () => {
		const res = await probe_app(ok({ done: true })).request("/probe");
		expect(res.status).toBe(200);
	});
});

describe("media_scope_denial", () => {
	test("api keys: only all/media pass, project-scoped never", () => {
		expect(media_scope_denial("api", "all", null)).toBeNull();
		expect(media_scope_denial("api", "media", null)).toBeNull();
		expect(media_scope_denial("api", "devpad", null)).toBe("scope");
		expect(media_scope_denial("api", null, null)).toBe("scope");
		expect(media_scope_denial("api", "all", "proj")).toBe("project_scoped");
	});

	test("cookie sessions pass; the check channel is constrained upstream", () => {
		expect(media_scope_denial("user", null, null)).toBeNull();
		expect(media_scope_denial("check", null, null)).toBeNull();
	});
});
