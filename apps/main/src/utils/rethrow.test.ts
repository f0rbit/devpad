import { describe, expect, test } from "bun:test";
import { rethrow } from "./api-client";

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
});
