/**
 * The inbox's "waiting on you" items: every review source, listed once,
 * owner-only, dismissable without deciding anything, within the statement
 * budget. The queue's own visibility rules are tested with `docs/reviews`.
 */

import { Database as BunSqlite } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createBunDatabase, migrateBunDatabase } from "@devpad/schema/database/bun";
import {
	annotation_thread,
	pipeline_package,
	pipeline_run,
	signoff,
	task_event,
	task_link,
	todo_updates,
	tracker_result,
} from "@devpad/schema/database/schema";
import type { Database } from "@devpad/schema/database/types";
import { create_memory_backend } from "@f0rbit/corpus";
import { eq } from "drizzle-orm";
import { pending_reviews } from "../../docs/reviews.js";
import { request_checkpoint } from "../../docs/signoff.js";
import { push_document } from "../../docs/store.js";
import { create_thread } from "../../docs/threads.js";
import { seed_project, seed_task, seed_user } from "../../docs/__tests__/integration/helpers.js";
import { digest, dismiss, inbox } from "../inbox.js";

const HTML = "<p>The quick brown fox jumps over the lazy dog.</p>";
const SHA = "31cde94aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

const counting_db = (): { db: Database; counts: string[] } => {
	const sqlite = new BunSqlite(":memory:");
	migrateBunDatabase(sqlite);
	const counts: string[] = [];
	const raw_prepare = sqlite.prepare;
	Object.defineProperty(sqlite, "prepare", {
		value: (statement: string) => {
			counts.push(statement);
			return raw_prepare.call(sqlite, statement);
		},
	});
	return { db: createBunDatabase(sqlite), counts };
};

const seed = async () => {
	const { db, counts } = counting_db();
	const owner = (await seed_user(db)).id;
	const stranger = (await seed_user(db)).id;
	const project = await seed_project(db, owner, { project_id: "groundwork" });
	const actor = { owner_id: owner, auth_channel: "api" as const };

	const backend = create_memory_backend();
	const doc = await push_document(
		db,
		backend,
		{ project_id: project.id, kind: "plan", title: "Plan", html: HTML },
		"api",
	);
	if (!doc.ok) throw new Error("push failed");
	const start = HTML.indexOf("brown fox");
	const thread = await create_thread(
		db,
		backend,
		doc.value.id,
		{
			quote: "brown fox",
			prefix: HTML.slice(start - 10, start),
			suffix: HTML.slice(start + 9, start + 19),
			start,
			end: start + 9,
			body: "must fix",
			blocking: true,
		},
		{ author: owner, channel: "user" },
	);
	if (!thread.ok) throw new Error("thread failed");

	const requested = await request_checkpoint(
		db,
		{ project_id: project.id, subject_kind: "doc_version", subject_id: doc.value.id, checkpoint: "design", blocks: [] },
		actor,
	);
	if (!requested.ok) throw new Error("checkpoint failed");

	const packages = await db
		.insert(pipeline_package)
		.values({ owner_id: owner, name: "groundwork", project_id: project.id, repo_url: "https://github.com/acme/gw" })
		.returning();
	const runs = await db
		.insert(pipeline_run)
		.values({
			package_id: packages[0].id,
			version_set_id: "vs",
			commit_sha: SHA,
			shape: "atomic",
			status: "awaiting_approval",
			current_stage: "staging",
			resolved_rollout: { type: "atomic" },
			resolved_gates: { "staging→production": { type: "manual" } } as never,
		})
		.returning();

	const tracked = await db.insert(tracker_result).values({ project_id: project.id, data: [] }).returning();
	await db.insert(todo_updates).values({ project_id: project.id, new_id: tracked[0].id, data: [] });

	const human = await seed_task(db, owner, { project_id: project.id, kind: "human" });

	return {
		db,
		counts,
		owner,
		stranger,
		approval: requested.value.task_id,
		signoff_id: requested.value.signoff.id,
		run_id: runs[0].id,
		human: human.id,
		options: { review_operators: new Set([owner, stranger]) },
	};
};

const read = async (db: Database, user_id: string, options: Parameters<typeof inbox>[3]) => {
	const page = await inbox(db, user_id, null, options);
	if (!page.ok) throw new Error("inbox failed");
	return page.value;
};

const kinds = (page: Awaited<ReturnType<typeof read>>): string[] =>
	(page.reviews ?? []).map((item) => item.review).toSorted();

/** The approval task of a sign-off becomes "unblocked" once something it waited on completes. */
const unblock = async (db: Database, owner: string, task_id: string): Promise<void> => {
	const blocker = await seed_task(db, owner, { progress: "COMPLETED" });
	await db.insert(task_link).values({ src_id: blocker.id, dst_id: task_id, kind: "blocks" });
	await db.insert(task_event).values({
		kind: "task.completed",
		subject_id: blocker.id,
		actor: "user",
		payload: { kind: "task.completed", via: "user" },
		occurred_at: "2026-12-15T10:00:00Z",
	});
};

describe("waiting on you in the inbox", () => {
	test("without the opt-in the answer keeps its old shape", async () => {
		const f = await seed();
		const page = await read(f.db, f.owner, {});
		expect(Object.keys(page).toSorted()).toEqual(["cursor", "items", "reset"]);
		const groups = await digest(f.db, f.owner);
		expect(groups.ok && Object.keys(groups.value).toSorted()).toEqual([
			"needs_you",
			"stale",
			"unblocked",
			"unmapped_repos",
			"unreleased",
		]);
	});

	test("lists every kind with a readable title, and human tasks only as needs_you", async () => {
		const f = await seed();
		const page = await read(f.db, f.owner, f.options);
		expect(kinds(page)).toEqual(["annotation", "pipeline_gate", "scan_diff", "signoff"]);
		const by_kind = new Map((page.reviews ?? []).map((item) => [item.review, item]));
		expect(by_kind.get("pipeline_gate")?.title).toBe("groundwork: deploy to production (31cde94)");
		expect(by_kind.get("pipeline_gate")?.key).toBe(`review:pipeline_gate:${f.run_id}:staging`);
		expect(by_kind.get("pipeline_gate")?.path).toBe(`/project/groundwork/pipeline/runs/${f.run_id}`);
		expect(by_kind.get("signoff")?.title).toBe("groundwork: design sign-off - Plan");
		expect(by_kind.get("annotation")?.title).toBe('groundwork: blocking comment on "Plan"');
		expect(by_kind.get("scan_diff")?.project?.slug).toBe("groundwork");
		expect(page.items.map((item) => item.key)).toEqual([`needs_you:${f.human}`]);
	});

	test("the digest carries the same reviews", async () => {
		const f = await seed();
		const groups = await digest(f.db, f.owner, f.options);
		expect(groups.ok && groups.value.reviews?.length).toBe(4);
	});

	test("an approval task with a sign-off appears once, even when it is unblocked or the sign-off dismissed", async () => {
		const f = await seed();
		await unblock(f.db, f.owner, f.approval);
		expect((await read(f.db, f.owner, {})).items.map((item) => item.key)).toContain(`unblocked:${f.approval}`);
		const page = await read(f.db, f.owner, f.options);
		expect(page.items.map((item) => item.key)).not.toContain(`unblocked:${f.approval}`);
		await dismiss(f.db, f.owner, `review:signoff:${f.signoff_id}`);
		const after = await read(f.db, f.owner, f.options);
		expect(after.items.map((item) => item.key)).not.toContain(`unblocked:${f.approval}`);
	});

	test("another user sees none of it, and only operators see deploy approvals", async () => {
		const f = await seed();
		expect((await read(f.db, f.stranger, f.options)).reviews).toEqual([]);
		const page = await read(f.db, f.owner, { review_operators: new Set() });
		expect(kinds(page)).toEqual(["annotation", "scan_diff", "signoff"]);
	});

	test("anything resolved elsewhere is gone on the next read", async () => {
		const f = await seed();
		await f.db.update(pipeline_run).set({ status: "succeeded" });
		await f.db.update(signoff).set({ decision: "approved" });
		await f.db.update(annotation_thread).set({ status: "resolved" });
		await f.db.update(todo_updates).set({ status: "ACCEPTED" });
		expect((await read(f.db, f.owner, f.options)).reviews).toEqual([]);
	});

	test("dismissing hides it from the inbox only, and a later wait comes back", async () => {
		const f = await seed();
		const key = `review:pipeline_gate:${f.run_id}:staging`;
		await dismiss(f.db, f.owner, key);
		expect(kinds(await read(f.db, f.owner, f.options))).toEqual(["annotation", "scan_diff", "signoff"]);

		const website = await pending_reviews(f.db, f.owner, f.options.review_operators);
		expect(website.ok && website.value.map((item) => item.kind)).toContain("pipeline_gate");
		const runs = await f.db.select().from(pipeline_run).where(eq(pipeline_run.id, f.run_id));
		expect(runs[0].status).toBe("awaiting_approval");

		await f.db.update(pipeline_run).set({ current_stage: "production" });
		expect(kinds(await read(f.db, f.owner, f.options))).toContain("pipeline_gate");
	});

	test("statement budget: 6 and 5 for an operator, one fewer otherwise, whatever the size", async () => {
		const f = await seed();
		for (let i = 0; i < 3; i += 1) {
			const tracked = await f.db.select().from(tracker_result);
			const rows = await f.db.select().from(todo_updates);
			await f.db.insert(todo_updates).values({ project_id: rows[0].project_id, new_id: tracked[0].id, data: [] });
		}
		const count = async (run: () => Promise<unknown>): Promise<number> => {
			f.counts.length = 0;
			await run();
			return f.counts.length;
		};
		const none = { review_operators: new Set<string>() };
		expect(await count(() => inbox(f.db, f.owner, null, f.options))).toBe(6);
		expect(await count(() => digest(f.db, f.owner, f.options))).toBe(5);
		expect(await count(() => inbox(f.db, f.owner, null, none))).toBe(5);
		expect(await count(() => digest(f.db, f.owner, none))).toBe(4);
		expect(await count(() => inbox(f.db, f.owner))).toBe(2);
	});
});
