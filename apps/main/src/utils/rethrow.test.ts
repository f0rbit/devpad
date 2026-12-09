import { describe, expect, test } from "bun:test";
import { rethrow } from "./api-client";
import { error_copy, error_route, is_error_signal } from "./error-page";

describe("rethrow", () => {
	test("keeps the upstream status", () => {
		expect(rethrow({ message: "gone", code: "NOT_FOUND", status_code: 404 }).status).toBe(404);
	});

	// Found by the render crawl: `/project/create` answered 200 with the bare
	// body "AUTHENTICATION_ERROR" because the client's typed errors carried no
	// status and `new Response(body, { status: undefined })` defaults to 200.
	test("an error without a status never becomes a 200 page", () => {
		expect(rethrow({ message: "offline", code: "NETWORK_ERROR" }).status).toBe(502);
	});

	test("never carries the raw error code as the body", () => {
		expect(rethrow({ message: "no token", code: "AUTHENTICATION_ERROR", status_code: 401 }).body).toBeNull();
	});

	test("is an error signal the middleware renders as an error page", () => {
		const response = rethrow({ message: "no token", code: "AUTHENTICATION_ERROR", status_code: 401 });
		expect(is_error_signal("GET", "/project/create", response)).toBe(true);
	});
});

describe("error pages", () => {
	test("a response with a body is the page's own content", () => {
		expect(is_error_signal("GET", "/x", new Response("custom", { status: 404 }))).toBe(false);
	});

	test("api routes and writes are never rewritten", () => {
		const response = new Response(null, { status: 401 });
		expect(is_error_signal("GET", "/api/v1/projects", response)).toBe(false);
		expect(is_error_signal("POST", "/project/create", response)).toBe(false);
	});

	test("a redirect is not an error", () => {
		expect(is_error_signal("GET", "/x", new Response(null, { status: 302 }))).toBe(false);
	});

	test("401 has its own page, everything else renders through the 404 page", () => {
		expect(error_route(401)).toBe("/401");
		expect(error_route(403)).toBe("/404");
		expect(error_route(502)).toBe("/404");
	});

	test("unknown statuses fall back by class", () => {
		expect(error_copy(503).label).toBe("something went wrong");
		expect(error_copy(418).label).toBe("request failed");
	});
});
