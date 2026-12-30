import { describe, expect, test } from "bun:test";
import type { ReviewItem } from "@devpad/api";
import { awaits_signoff, card_covers, decision_href, pending_signoff_of, sign_off_action } from "./sign-off";

const task = { id: "task-1", kind: "approval", progress: "UNSTARTED", stage: null } as const;

const item = (overrides: Partial<ReviewItem> = {}): ReviewItem => ({
	kind: "signoff",
	subject_id: "signoff-1",
	task_id: "task-1",
	title: "plan checkpoint",
	project_id: null,
	created_at: "2026-01-01",
	path: "/project/devpad/work?node=other",
	...overrides,
});

describe("sign_off_action", () => {
	test("approval tasks are decided, human tasks completed", () => {
		expect(sign_off_action(task)).toBe("decide");
		expect(sign_off_action({ ...task, kind: "human" })).toBe("complete");
		expect(sign_off_action({ ...task, kind: "task" })).toBeNull();
	});

	test("nothing to do on completed or locked tasks", () => {
		expect(sign_off_action({ ...task, progress: "COMPLETED" })).toBeNull();
		expect(sign_off_action({ ...task, kind: "human", locked_fields: ["title"] })).toBeNull();
	});
});

describe("pending_signoff_of", () => {
	test("matches the signoff hanging off the task", () => {
		expect(pending_signoff_of([item()], "task-1")?.subject_id).toBe("signoff-1");
		expect(pending_signoff_of([item()], "task-2")).toBeNull();
		expect(pending_signoff_of([item({ kind: "human_task" })], "task-1")).toBeNull();
	});
});

const loaded = async () => ({ ok: true as const, value: { items: [item()] } });
const failed = async () => ({ ok: false as const });

describe("awaits_signoff", () => {
	test("only an open approval task with a pending signoff", async () => {
		expect(await awaits_signoff(task, loaded)).toBe(true);
		expect(await awaits_signoff({ ...task, id: "task-2" }, loaded)).toBe(false);
		expect(await awaits_signoff({ ...task, kind: "task" }, loaded)).toBe(false);
		expect(await awaits_signoff({ ...task, progress: "COMPLETED" }, loaded)).toBe(false);
	});

	test("a failed lookup counts as pending", async () => {
		expect(await awaits_signoff(task, failed)).toBe(true);
	});
});

describe("decision_href", () => {
	test("opens the grouped view on the task, or its page without a project", () => {
		expect(decision_href("devpad", "task-1")).toBe("/project/devpad?view=list&group=parent&node=task-1");
		expect(decision_href(null, "task-1")).toBe("/todo/task-1");
	});
});

describe("card_covers", () => {
	const own = item({ path: "/project/devpad/work?node=task-1" });

	test("only a stage signoff on this task at a stage with a card", () => {
		expect(card_covers({ ...task, stage: "plan" }, own)).toBe(true);
		expect(card_covers(task, own)).toBe(false);
		expect(card_covers({ ...task, stage: "plan" }, item())).toBe(false);
	});
});
