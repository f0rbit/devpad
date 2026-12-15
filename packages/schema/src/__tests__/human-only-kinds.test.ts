import { describe, expect, it } from "bun:test";
import { HUMAN_ONLY_KINDS, TASK_KINDS, task } from "../database/schema.js";

describe("HUMAN_ONLY_KINDS", () => {
	it("holds exactly approval and human", () => {
		expect([...HUMAN_ONLY_KINDS]).toEqual(["approval", "human"]);
	});

	it("members are task kinds", () => {
		for (const kind of HUMAN_ONLY_KINDS) {
			expect(TASK_KINDS).toContain(kind);
		}
	});

	it("the widened enum accepts the human kind in the drizzle column type", () => {
		const kinds = task.kind.enumValues;
		expect(kinds).toContain("human");
		expect(kinds).toContain("approval");
	});
});
