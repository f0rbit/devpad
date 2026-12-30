import { describe, expect, test } from "bun:test";
import { approval_error_message } from "../../src/pipelines-approval";

describe("approval_error_message", () => {
	test("maps human_approval_required by code to the web UI pointer", () => {
		const message = approval_error_message({ code: "human_approval_required", message: "Request failed" });
		expect(message).toContain("devpad web UI while signed in");
		expect(message).toContain("?tab=grants");
		expect(message).not.toContain("DEVPAD_USER_ID");
	});

	test("passes other errors through", () => {
		expect(approval_error_message({ code: "conflict", message: "run is superseded" })).toBe("run is superseded");
	});
});
