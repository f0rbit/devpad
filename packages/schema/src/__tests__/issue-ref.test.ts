import { describe, expect, it } from "bun:test";
import { external_ref, issue_ref } from "../validation.js";

describe("issue_ref", () => {
	it("accepts any owner/name repo", () => {
		for (const repo of ["f0rbit/devpad", "acme/widgets", "F0rbit-Co/my.lib_x"]) {
			const parsed = issue_ref.safeParse({ type: "issue", repo, number: 12 });
			expect(parsed.success).toBe(true);
		}
	});

	it("rejects an owner with invalid characters (GitHub allows no underscores)", () => {
		const parsed = issue_ref.safeParse({ type: "issue", repo: "my_owner/widgets", number: 12 });
		expect(parsed.success).toBe(false);
	});

	it("rejects a missing owner or repo name", () => {
		expect(issue_ref.safeParse({ type: "issue", repo: "widgets", number: 12 }).success).toBe(false);
		expect(issue_ref.safeParse({ type: "issue", repo: "f0rbit/", number: 12 }).success).toBe(false);
		expect(issue_ref.safeParse({ type: "issue", repo: "/widgets", number: 12 }).success).toBe(false);
	});

	it("rejects an owner over 39 chars", () => {
		const parsed = issue_ref.safeParse({ type: "issue", repo: `${"a".repeat(40)}/widgets`, number: 12 });
		expect(parsed.success).toBe(false);
	});

	it("rejects a repo name over 100 chars", () => {
		const parsed = issue_ref.safeParse({ type: "issue", repo: `f0rbit/${"a".repeat(101)}`, number: 12 });
		expect(parsed.success).toBe(false);
	});

	it("rejects a zero issue number", () => {
		const parsed = issue_ref.safeParse({ type: "issue", repo: "f0rbit/devpad", number: 0 });
		expect(parsed.success).toBe(false);
	});

	it("joins the external_ref discriminated union", () => {
		const parsed = external_ref.safeParse({ type: "issue", repo: "acme/vault", number: 7 });
		expect(parsed.success).toBe(true);
		if (parsed.success) {
			expect(parsed.data).toEqual({ type: "issue", repo: "acme/vault", number: 7 });
		}
	});
});
