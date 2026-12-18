import { describe, expect, it } from "bun:test";
import { task_issue_read } from "../validation.js";

// AD-25 (phase 6) — `autonomy` rides every mirror-binding read. The server
// computes it (6.5) from labels + user-channel tags; the schema's
// `.default("notify")` is the fail-closed fallback, never a caller input.
describe("task_issue_read.autonomy", () => {
	const base = {
		repo: "acme/widgets",
		number: 7,
		url: "https://github.com/acme/widgets/issues/7",
		state: "open",
		state_reason: null,
		labels: ["bug"],
		comments: 0,
		author_login: "someone",
		trusted_author: true,
		complete_on: "closed",
		detached: false,
	};

	it("fills the fail-closed default when the server omits it", () => {
		const parsed = task_issue_read.parse(base);
		expect(parsed.autonomy).toBe("notify");
	});

	it("accepts every ladder value verbatim from the server", () => {
		for (const autonomy of ["notify", "queue", "auto"] as const) {
			expect(task_issue_read.parse({ ...base, autonomy }).autonomy).toBe(autonomy);
		}
	});

	it("rejects an invented autonomy value", () => {
		expect(task_issue_read.safeParse({ ...base, autonomy: "yolo" }).success).toBe(false);
	});
});
