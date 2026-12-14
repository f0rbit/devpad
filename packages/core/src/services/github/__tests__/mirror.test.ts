import { describe, expect, test } from "bun:test";
import type { Database } from "@devpad/schema/database/types";
import { task, task_issue } from "@devpad/schema/database/schema";
import { eq } from "drizzle-orm";
import { delete_mirror, detach_mirrors, upsert_mirror } from "../mirror.js";
import { create_test_db, events_for, make_issue, mirror_of, seed_mapped_project } from "./helpers.js";

const task_of = async (db: Database, task_id: string) => {
	const rows = await db.select().from(task).where(eq(task.id, task_id));
	return rows[0] ?? null;
};

const kind_actor = (events: Awaited<ReturnType<typeof events_for>>) => events.map((e) => `${e.kind}/${e.actor}`);

describe("upsert_mirror", () => {
	test("full lifecycle: open → edit → label → comment → close → delete", async () => {
		const db = create_test_db();
		const { installation, project } = await seed_mapped_project(db, {});
		const installation_id = installation.installation_id;
		const issue = make_issue({ repo_id: 4100, number: 12 });

		// open
		const created = await upsert_mirror(db, installation_id, issue, project);
		expect(created.ok).toBe(true);
		if (!created.ok) throw created.error;
		expect(created.value.kind).toBe("created");
		const task_id = created.value.task.id;

		const created_row = await task_of(db, task_id);
		expect(created_row?.title).toBe(issue.title);
		expect(created_row?.description).toBe(issue.body);
		expect(created_row?.project_id).toBe(project.id);
		expect(created_row?.parent_id).toBeNull();
		expect(created_row?.created_by).toBe("github");
		expect(created_row?.modified_by).toBe("github");
		expect(created_row?.progress).toBe("UNSTARTED");
		expect(created_row?.rank).not.toBe("");

		const created_mirror = await mirror_of(db, task_id);
		expect(created_mirror?.installation_id).toBe(installation_id);
		expect(created_mirror?.repo_id).toBe(4100);
		expect(created_mirror?.number).toBe(12);
		expect(created_mirror?.complete_on).toBe("closed");
		expect(created_mirror?.detached_at).toBeNull();
		expect(created_mirror?.state).toBe("open");

		let events = await events_for(db, task_id);
		expect(kind_actor(events)).toEqual(["task.created/github"]);

		// edit (owned fields: title + description)
		const edited = make_issue({
			...issue,
			title: "Renamed by GitHub",
			body: "New body",
			gh_updated_at: "2026-12-14T10:05:00Z",
		});
		const edit_result = await upsert_mirror(db, installation_id, edited, project);
		if (!edit_result.ok) throw edit_result.error;
		expect(edit_result.value.kind).toBe("updated");
		const edited_row = await task_of(db, task_id);
		expect(edited_row?.title).toBe("Renamed by GitHub");
		expect(edited_row?.description).toBe("New body");
		expect(edited_row?.modified_by).toBe("github");

		// label
		const labelled = make_issue({ ...edited, labels: ["bug", "help wanted"], gh_updated_at: "2026-12-14T10:06:00Z" });
		await upsert_mirror(db, installation_id, labelled, project);
		expect((await mirror_of(db, task_id))?.labels).toEqual(["bug", "help wanted"]);

		// comment
		const commented = make_issue({ ...labelled, comments: 5, gh_updated_at: "2026-12-14T10:07:00Z" });
		await upsert_mirror(db, installation_id, commented, project);
		expect((await mirror_of(db, task_id))?.comments).toBe(5);

		// every mirror write so far carried exactly one github event
		events = await events_for(db, task_id);
		expect(events.every((e) => e.actor === "github")).toBe(true);
		expect(events).toHaveLength(4); // created + edit + label + comment

		// close → completes through the engine
		const closed = make_issue({ ...commented, state: "closed", gh_updated_at: "2026-12-14T10:08:00Z" });
		const close_result = await upsert_mirror(db, installation_id, closed, project);
		if (!close_result.ok) throw close_result.error;
		expect(close_result.value.task.progress).toBe("COMPLETED");
		expect((await mirror_of(db, task_id))?.state).toBe("closed");
		events = await events_for(db, task_id);
		// the close's completion fires inside the write; the write's own
		// task.updated event is derived afterwards (write_with_event order)
		expect(kind_actor(events)).toEqual([
			"task.created/github",
			"task.updated/github",
			"task.updated/github",
			"task.updated/github",
			"task.completed/github", // the engine's completion
			"task.updated/github", // the close's state write
		]);

		// delete → soft-delete, link kept
		const deleted = await delete_mirror(db, { repo_id: 4100, number: 12 });
		if (!deleted.ok) throw deleted.error;
		expect(deleted.value?.task_id).toBe(task_id);
		const deleted_row = await task_of(db, task_id);
		expect(deleted_row?.deleted).toBe(true);
		expect(await mirror_of(db, task_id)).not.toBeNull();
	});

	test("an identical payload is a no-op", async () => {
		const db = create_test_db();
		const { installation, project } = await seed_mapped_project(db, {});
		const issue = make_issue({ repo_id: 4101, number: 3, gh_updated_at: "2026-12-14T10:00:00Z" });

		const created = await upsert_mirror(db, installation.installation_id, issue, project);
		if (!created.ok) throw created.error;
		const task_id = created.value.task.id;
		const before_row = await task_of(db, task_id);
		const events_before = await events_for(db, task_id);

		const again = await upsert_mirror(db, installation.installation_id, issue, project);
		if (!again.ok) throw again.error;
		expect(again.value.kind).toBe("noop");
		expect(again.value.reason).toBe("identical");
		expect(again.value.task?.id).toBe(task_id);

		const after_row = await task_of(db, task_id);
		expect(after_row?.updated_at).toBe(before_row?.updated_at);
		expect(await events_for(db, task_id)).toEqual(events_before);
	});

	test("an older gh_updated_at is a stale no-op", async () => {
		const db = create_test_db();
		const { installation, project } = await seed_mapped_project(db, {});
		const issue = make_issue({ repo_id: 4102, number: 4, gh_updated_at: "2026-12-14T12:00:00Z" });

		const created = await upsert_mirror(db, installation.installation_id, issue, project);
		if (!created.ok) throw created.error;
		const task_id = created.value.task.id;
		const events_before = await events_for(db, task_id);

		const stale = make_issue({ ...issue, title: "Out of order", gh_updated_at: "2026-12-14T11:00:00Z" });
		const stale_result = await upsert_mirror(db, installation.installation_id, stale, project);
		if (!stale_result.ok) throw stale_result.error;
		expect(stale_result.value.kind).toBe("noop");
		expect(stale_result.value.reason).toBe("stale");

		expect((await task_of(db, task_id))?.title).toBe(issue.title);
		expect(await events_for(db, task_id)).toEqual(events_before);
	});

	test("an already-closed fresh issue completes the task at creation", async () => {
		const db = create_test_db();
		const { installation, project } = await seed_mapped_project(db, {});

		const closed_issue = make_issue({ repo_id: 4103, number: 5, state: "closed" });
		const created = await upsert_mirror(db, installation.installation_id, closed_issue, project);
		if (!created.ok) throw created.error;

		expect(created.value.task.progress).toBe("COMPLETED");
		const kinds = (await events_for(db, created.value.task.id)).map((e) => e.kind);
		expect(kinds).toEqual(["task.created", "task.completed"]);
	});

	test("complete_on released closes the issue without completing the task", async () => {
		const db = create_test_db();
		const { installation, project } = await seed_mapped_project(db, {});
		const issue = make_issue({ repo_id: 4104, number: 6 });

		const created = await upsert_mirror(db, installation.installation_id, issue, project);
		if (!created.ok) throw created.error;
		const task_id = created.value.task.id;

		await db.update(task_issue).set({ complete_on: "released" }).where(eq(task_issue.task_id, task_id));

		const closed_issue = make_issue({ ...issue, state: "closed", gh_updated_at: "2026-12-14T11:00:00Z" });
		const closed = await upsert_mirror(db, installation.installation_id, closed_issue, project);
		if (!closed.ok) throw closed.error;

		expect(closed.value.task.progress).toBe("UNSTARTED");
		expect((await mirror_of(db, task_id))?.state).toBe("closed");
		const kinds = (await events_for(db, task_id)).map((e) => e.kind);
		expect(kinds).not.toContain("task.completed");
	});

	test("reopen goes through the engine with actor github", async () => {
		const db = create_test_db();
		const { installation, project } = await seed_mapped_project(db, {});
		const issue = make_issue({ repo_id: 4105, number: 7 });

		const created = await upsert_mirror(db, installation.installation_id, issue, project);
		if (!created.ok) throw created.error;
		const task_id = created.value.task.id;

		// Fixture: the task was completed by POLICY (the engine's other reopenable
		// completion). The github-completion → github-reopen chain itself needs
		// task 1.4's via_for/reopen change and is covered there; this test pins
		// the mirror's reopen path to the engine either way.
		await db.update(task).set({ progress: "COMPLETED", completed_via: "policy" }).where(eq(task.id, task_id));
		await db.update(task_issue).set({ state: "closed" }).where(eq(task_issue.task_id, task_id));

		const reopened_issue = make_issue({ ...issue, state: "open", gh_updated_at: "2026-12-14T12:00:00Z" });
		const reopened = await upsert_mirror(db, installation.installation_id, reopened_issue, project);
		if (!reopened.ok) throw reopened.error;

		expect(reopened.value.task.progress).toBe("IN_PROGRESS");
		expect(reopened.value.task.completed_via).toBeNull();
		expect((await mirror_of(db, task_id))?.state).toBe("open");
		const events = await events_for(db, task_id);
		expect(kind_actor(events)).toContain("task.reopened/github");
	});

	test("close then reopen round-trips through the real engine (completed_via github)", async () => {
		const db = create_test_db();
		const { installation, project } = await seed_mapped_project(db, { repo_id: 4201 });
		const issue = make_issue({ repo_id: 4201, number: 9, gh_updated_at: "2026-12-14T10:00:00Z" });
		const created = await upsert_mirror(db, installation.installation_id, issue, project);
		if (!created.ok) throw created.error;
		const task_id = created.value.task.id;

		const closed = await upsert_mirror(
			db,
			installation.installation_id,
			{ ...issue, state: "closed", gh_updated_at: "2026-12-14T11:00:00Z" },
			project,
		);
		if (!closed.ok) throw closed.error;
		expect(closed.value.task.progress).toBe("COMPLETED");
		expect(closed.value.task.completed_via).toBe("github");

		const reopened = await upsert_mirror(
			db,
			installation.installation_id,
			{ ...issue, state: "open", gh_updated_at: "2026-12-14T12:00:00Z" },
			project,
		);
		if (!reopened.ok) throw reopened.error;
		expect(reopened.value.task.id).toBe(task_id);
		expect(reopened.value.task.progress).not.toBe("COMPLETED");
		expect(reopened.value.task.completed_via).toBeNull();
	});

	test("delete_mirror on an unknown issue writes nothing", async () => {
		const db = create_test_db();
		const deleted = await delete_mirror(db, { repo_id: 4199, number: 99 });
		expect(deleted.ok).toBe(true);
		expect(deleted.value).toBeNull();
	});
});

describe("detach_mirrors", () => {
	test("detaches by installation, keeps the link, and the mirror stops writing", async () => {
		const db = create_test_db();
		const tenant_a = await seed_mapped_project(db, {});
		const tenant_b = await seed_mapped_project(db, {});
		const issue_1 = make_issue({ repo_id: 4200, number: 1 });
		const issue_2 = make_issue({ repo_id: 4201, number: 2 });

		const r1 = await upsert_mirror(db, tenant_a.installation.installation_id, issue_1, tenant_a.project);
		const r2 = await upsert_mirror(db, tenant_a.installation.installation_id, issue_2, tenant_a.project);
		const r3 = await upsert_mirror(
			db,
			tenant_b.installation.installation_id,
			make_issue({ repo_id: 4202, number: 3 }),
			tenant_b.project,
		);
		if (!r1.ok) throw r1.error;
		if (!r2.ok) throw r2.error;
		if (!r3.ok) throw r3.error;

		const detached = await detach_mirrors(db, { installation_id: tenant_a.installation.installation_id });
		if (!detached.ok) throw detached.error;
		expect(detached.value.detached).toBe(2);

		// the mirror rows keep their issue links — nothing is deleted
		const mirror_1 = await mirror_of(db, r1.value.task.id);
		expect(mirror_1?.detached_at).not.toBeNull();
		expect(mirror_1?.url).toBe(issue_1.url);

		// the mirror stops writing: a later event is a detached no-op
		const later = make_issue({
			...issue_1,
			title: "Should not apply",
			gh_updated_at: "2026-12-14T23:00:00Z",
		});
		const after = await upsert_mirror(db, tenant_a.installation.installation_id, later, tenant_a.project);
		if (!after.ok) throw after.error;
		expect(after.value).toEqual({ kind: "noop", reason: "detached", task: null });
		expect((await task_of(db, r1.value.task.id))?.title).toBe(issue_1.title);

		// the other tenant's mirror is untouched
		expect((await mirror_of(db, r3.value.task.id))?.detached_at).toBeNull();

		// repo scope detaches only that repo's mirrors
		const by_repo = await detach_mirrors(db, { repo_id: 4202 });
		if (!by_repo.ok) throw by_repo.error;
		expect(by_repo.value.detached).toBe(1);
		expect((await mirror_of(db, r3.value.task.id))?.detached_at).not.toBeNull();

		// detaching twice is a no-op (already detached rows stay untouched)
		const twice = await detach_mirrors(db, { installation_id: tenant_a.installation.installation_id });
		if (!twice.ok) throw twice.error;
		expect(twice.value.detached).toBe(0);
	});
});
