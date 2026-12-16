import { describe, expect, test } from "bun:test";
import { DUPLICATE_SCORE_THRESHOLD, find_duplicates, score_duplicate, tokenize } from "../dedupe.js";

describe("tokenize", () => {
	test("lowercases and splits on non-alphanumerics, dropping short tokens", () => {
		expect(tokenize("Fix the Frobnicator! (v2)")).toEqual(new Set(["fix", "the", "frobnicator"]));
	});

	test("an empty or stopword-only string yields no tokens", () => {
		expect(tokenize("a an of")).toEqual(new Set());
	});
});

describe("score_duplicate", () => {
	test("identical title and body scores 1.0", () => {
		expect(
			score_duplicate("Fix the frobnicator", "It frobnicates too hard", {
				title: "Fix the frobnicator",
				body: "It frobnicates too hard",
			}),
		).toBe(1);
	});

	test("disjoint titles score below the threshold", () => {
		const score = score_duplicate("Migrate the auth flow to OIDC", null, {
			title: "Upgrade the payment webhook",
			body: null,
		});
		expect(score).toBeLessThan(DUPLICATE_SCORE_THRESHOLD);
	});
});

describe("find_duplicates", () => {
	const candidates = [
		{
			task_id: "task_a",
			title: "Fix the frobnicator",
			body: "It frobnicates too hard",
			repo: "acme/widgets",
			number: 7,
		},
		{
			task_id: "task_b",
			title: "Upgrade the payment webhook",
			body: "Stripe changed their schema",
			repo: "acme/widgets",
			number: 9,
		},
	];

	test("returns only candidates at or above the threshold, best first, as wire refs", () => {
		const dupes = find_duplicates({ title: "Fix the frobnicator", body: "It frobnicates too hard" }, candidates);
		expect(dupes).toHaveLength(1);
		expect(dupes[0]).toEqual({
			task_id: "task_a",
			title: "Fix the frobnicator",
			issue: { type: "issue", repo: "acme/widgets", number: 7 },
			score: 1,
		});
	});

	test("orders multiple matches by descending score", () => {
		const ranked = find_duplicates({ title: "Fix the frobnicator", body: "It frobnicates too hard" }, [
			{
				task_id: "task_weak",
				title: "Fix the frobnicator",
				body: "Unrelated body text entirely",
				repo: "acme/widgets",
				number: 2,
			},
			{
				task_id: "task_strong",
				title: "Fix the frobnicator",
				body: "It frobnicates too hard",
				repo: "acme/widgets",
				number: 3,
			},
		]);
		expect(ranked.map((candidate) => candidate.task_id)).toEqual(["task_strong", "task_weak"]);
	});
});
