import { beforeEach, describe, expect, test } from "bun:test";
import { signoff, task } from "@devpad/schema/database/schema";
import type { Database } from "@devpad/schema/database/types";
import { type Backend, create_memory_backend } from "@f0rbit/corpus";
import { eq } from "drizzle-orm";
import { graph } from "../../../index.js";
import { SqlCompletionEngine } from "../../../graph/completion.js";
import { upsertTask } from "../../../tasks.js";
import { pending_reviews } from "../../reviews.js";
import { decide_checkpoint, request_checkpoint } from "../../signoff.js";
import { create_test_db, seed_project, seed_task, seed_user } from "./helpers.js";

describe("completion of a task with a pending signoff", () => {
	let db: Database;
	let backend: Backend;
	let owner_id: string;
	let project_id: string;

	beforeEach(async () => {
		db = create_test_db();
		backend = create_memory_backend();
		owner_id = (await seed_user(db)).id;
		project_id = (await seed_project(db, owner_id)).id;
	});

	const request = async () => {
		const requested = await request_checkpoint(
			db,
			{ project_id, subject_kind: "stage", subject_id: "some-stage", checkpoint: "plan", blocks: [] },
			{ owner_id, auth_channel: "api" },
		);
		if (!requested.ok) throw new Error("request failed");
		return { task_id: requested.value.task_id, signoff_id: requested.value.signoff.id };
	};

	const decide = (signoff_id: string, decision: "approved" | "changes_requested") =>
		decide_checkpoint(db, backend, signoff_id, { decision }, { user_id: owner_id, auth_channel: "user" });

	const progress_of = async (id: string) => (await db.select().from(task).where(eq(task.id, id)))[0].progress;

	/** A plain task carrying a signoff, so the api-channel paths reach the signoff guard and not the kind guard. */
	const plain_task_with_signoff = async () => {
		const row = await seed_task(db, owner_id, { project_id });
		await db.insert(signoff).values({ subject_kind: "stage", subject_id: "s", checkpoint: "plan", task_id: row.id });
		return row;
	};

	test("/done is refused", async () => {
		const { task_id } = await request();

		const result = await new SqlCompletionEngine(db).complete(task_id, "user", 0);

		expect(result.ok ? null : result.error.kind).toBe("signoff_required");
		expect(await progress_of(task_id)).toBe("UNSTARTED");
	});

	test("upsertTask is refused before any field is written", async () => {
		const { task_id } = await request();

		const result = await upsertTask(
			db,
			{ id: task_id, owner_id, title: "renamed", progress: "COMPLETED" },
			[],
			owner_id,
			"user",
		);

		expect(result.ok ? null : result.error.kind).toBe("signoff_required");
		const rows = await db.select().from(task).where(eq(task.id, task_id));
		expect(rows[0].title).not.toBe("renamed");
		expect(rows[0].progress).toBe("UNSTARTED");
	});

	test("apply's complete op is refused", async () => {
		const row = await plain_task_with_signoff();

		const result = await graph.apply(
			db,
			{ idempotency_key: "signoff-guard", ops: [{ op: "complete", id: row.id, base_rev: row.rev }] },
			{ owner_id },
		);

		expect(result.ok).toBe(false);
		if (result.ok || result.error.kind !== "apply_op_failed") throw new Error("expected apply_op_failed");
		expect(result.error.error.kind).toBe("signoff_required");
		expect(await progress_of(row.id)).toBe("UNSTARTED");
	});

	test("decide(approved) completes the task", async () => {
		const { task_id, signoff_id } = await request();

		expect((await decide(signoff_id, "approved")).ok).toBe(true);
		expect(await progress_of(task_id)).toBe("COMPLETED");
	});

	test("decide(changes_requested) leaves the task open", async () => {
		const { task_id, signoff_id } = await request();

		expect((await decide(signoff_id, "changes_requested")).ok).toBe(true);
		expect(await progress_of(task_id)).toBe("UNSTARTED");
	});

	test("decide(approved) records a decision left behind by a completed task", async () => {
		const { task_id, signoff_id } = await request();
		await db.update(task).set({ progress: "COMPLETED" }).where(eq(task.id, task_id));

		const result = await decide(signoff_id, "approved");

		expect(result.ok ? result.value.decision : null).toBe("approved");
	});

	test("changes cannot be requested once an approval has completed the task", async () => {
		const { task_id, signoff_id } = await request();
		await db.update(task).set({ progress: "COMPLETED" }).where(eq(task.id, task_id));

		const result = await decide(signoff_id, "changes_requested");

		expect(result.ok ? null : result.error.kind).toBe("conflict");
	});

	test("an approval cannot complete the task once another decision is recorded", async () => {
		const { task_id, signoff_id } = await request();
		expect((await decide(signoff_id, "changes_requested")).ok).toBe(true);

		const result = await new SqlCompletionEngine(db).complete(task_id, "user", 0, signoff_id);

		expect(result.ok).toBe(false);
		expect(await progress_of(task_id)).toBe("UNSTARTED");
	});

	test("an approval task with no signoff completes", async () => {
		const row = await seed_task(db, owner_id, { project_id, kind: "approval" });

		const result = await new SqlCompletionEngine(db).complete(row.id, "user", row.rev);

		expect(result.ok).toBe(true);
		expect(await progress_of(row.id)).toBe("COMPLETED");
	});

	test("the pending review item carries the approval task id", async () => {
		const { task_id, signoff_id } = await request();

		const reviews = await pending_reviews(db, owner_id, new Set());

		if (!reviews.ok) throw new Error("reviews failed");
		const item = reviews.value.find((entry) => entry.subject_id === signoff_id);
		expect(item?.kind === "signoff" ? item.task_id : null).toBe(task_id);
	});
});
