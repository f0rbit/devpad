import { describe, expect, test } from "bun:test";
import { error_message_with_causes } from "../error-message";

describe("error_message_with_causes", () => {
	test("keeps the driver's reason from a wrapped cause", () => {
		const wrapped = new Error("Failed query: insert into x params: 1", {
			cause: new Error("FOREIGN KEY constraint failed"),
		});
		const message = error_message_with_causes(wrapped);
		expect(message).toContain("Failed query");
		expect(message).toContain("FOREIGN KEY constraint failed");
	});

	test("renders non-Error values without throwing", () => {
		expect(error_message_with_causes("boom")).toBe("boom");
		expect(error_message_with_causes({ a: 1 })).toBe("non-Error value");
	});

	test("a cyclic cause chain terminates", () => {
		const a = new Error("a");
		const b = new Error("b", { cause: a });
		a.cause = b;
		expect(error_message_with_causes(a).split(" | caused by: ").length).toBeLessThanOrEqual(5);
	});
});
