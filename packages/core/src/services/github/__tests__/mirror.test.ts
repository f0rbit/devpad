import { describe, expect, test } from "bun:test";
import type { Database } from "@devpad/schema/database/types";
import { github_repo_sync, task, task_issue } from "@devpad/schema/database/schema";
import { eq } from "drizzle-orm";
import { delete_task } from "../../tasks.js";
import { delete_mirror, detach_mirrors, upsert_mirror, type MirrorUpsertOptions } from "../mirror.js";
import {
	create_test_db,
	events_for,
	make_issue,
	mirror_of,
	seed_installation,
	seed_mapped_project,
	seed_project,
	seed_repo_sync,
	seed_user,
	webhook_opts,
} from "./helpers.js";

const task_of = async (db: Database, task_id: string) => {
	const rows = await db.select().from(task).where(eq(task.id, task_id));
	return rows[0] ?? null;
};

const kind_actor = (events: Awaited<ReturnType<typeof events_for>>) => events.map((e) => `${e.kind}/${e.actor}`);

const active_mirrors = async (db: Database, repo_id: number) => {
	const rows = await db.select().from(task_issue).where(eq(task_issue.repo_id, repo_id));
	return rows.filter((row) => row.detached_at === null);
};

const sync_row = async (db: Database, repo_id: number) => {
	const rows = await db.select().from(github_repo_sync).where(eq(github_repo_sync.repo_id, repo_id));
	return rows[0] ?? null;
};

describe("upsert_mirror", () => {
	test("full lifecycle: open → edit → label → comment → close → delete", async () => {
		const db = create_test_db();
		const { installation, project } = await seed_mapped_project(db, {});
		const installation_id = installation.installation_id;
		const tenant = { installation_id, user_id: installation.user_id ?? "" };
		const issue = make_issue({ repo_id: 4100, number: 12 });
		await seed_repo_sync(db, { installation_id, repo: issue.repo, repo_id: 4100 });

		// open
		const created = await upsert_mirror(db, tenant, issue, project, webhook_opts);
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
		// Not filed by devpad — a webhook mirror is null (fail closed, AD-25).
		expect(created_mirror?.filed_via).toBeNull();

		let events = await events_for(db, task_id);
		expect(kind_actor(events)).toEqual(["task.created/github"]);

		// edit (owned fields: title + description)
		const edited = make_issue({
			...issue,
			title: "Renamed by GitHub",
			body: "New body",
			gh_updated_at: "2026-12-14T10:05:00Z",
		});
		const edit_result = await upsert_mirror(db, tenant, edited, project, webhook_opts);
		if (!edit_result.ok) throw edit_result.error;
		expect(edit_result.value.kind).toBe("updated");
		const edited_row = await task_of(db, task_id);
		expect(edited_row?.title).toBe("Renamed by GitHub");
		expect(edited_row?.description).toBe("New body");
		expect(edited_row?.modified_by).toBe("github");

		// label
		const labelled = make_issue({ ...edited, labels: ["bug", "help wanted"], gh_updated_at: "2026-12-14T10:06:00Z" });
		await upsert_mirror(db, tenant, labelled, project, webhook_opts);
		expect((await mirror_of(db, task_id))?.labels).toEqual(["bug", "help wanted"]);

		// comment
		const commented = make_issue({ ...labelled, comments: 5, gh_updated_at: "2026-12-14T10:07:00Z" });
		await upsert_mirror(db, tenant, commented, project, webhook_opts);
		expect((await mirror_of(db, task_id))?.comments).toBe(5);

		// every mirror write so far carried exactly one github event
		events = await events_for(db, task_id);
		expect(events.every((e) => e.actor === "github")).toBe(true);
		expect(events).toHaveLength(4); // created + edit + label + comment

		// close → completes through the engine
		const closed = make_issue({ ...commented, state: "closed", gh_updated_at: "2026-12-14T10:08:00Z" });
		const close_result = await upsert_mirror(db, tenant, closed, project, webhook_opts);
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
		const deleted = await delete_mirror(db, { installation_id, repo_id: 4100, number: 12 });
		if (!deleted.ok) throw deleted.error;
		expect(deleted.value?.task_id).toBe(task_id);
		const deleted_row = await task_of(db, task_id);
		expect(deleted_row?.deleted).toBe(true);
		expect(await mirror_of(db, task_id)).not.toBeNull();
	});

	test("an identical payload is a no-op", async () => {
		const db = create_test_db();
		const { installation, project } = await seed_mapped_project(db, {});
		const tenant = { installation_id: installation.installation_id, user_id: installation.user_id ?? "" };
		const issue = make_issue({ repo_id: 4101, number: 3, gh_updated_at: "2026-12-14T10:00:00Z" });

		const created = await upsert_mirror(db, tenant, issue, project, webhook_opts);
		if (!created.ok) throw created.error;
		const task_id = created.value.task.id;
		const before_row = await task_of(db, task_id);
		const events_before = await events_for(db, task_id);

		const again = await upsert_mirror(db, tenant, issue, project, webhook_opts);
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
		const tenant = { installation_id: installation.installation_id, user_id: installation.user_id ?? "" };
		const issue = make_issue({ repo_id: 4102, number: 4, gh_updated_at: "2026-12-14T12:00:00Z" });

		const created = await upsert_mirror(db, tenant, issue, project, webhook_opts);
		if (!created.ok) throw created.error;
		const task_id = created.value.task.id;
		const events_before = await events_for(db, task_id);

		const stale = make_issue({ ...issue, title: "Out of order", gh_updated_at: "2026-12-14T11:00:00Z" });
		const stale_result = await upsert_mirror(db, tenant, stale, project, webhook_opts);
		if (!stale_result.ok) throw stale_result.error;
		expect(stale_result.value.kind).toBe("noop");
		expect(stale_result.value.reason).toBe("stale");

		expect((await task_of(db, task_id))?.title).toBe(issue.title);
		expect(await events_for(db, task_id)).toEqual(events_before);
	});

	test("an already-closed fresh issue completes the task at creation", async () => {
		const db = create_test_db();
		const { installation, project } = await seed_mapped_project(db, {});
		const tenant = { installation_id: installation.installation_id, user_id: installation.user_id ?? "" };

		const closed_issue = make_issue({ repo_id: 4103, number: 5, state: "closed" });
		const created = await upsert_mirror(db, tenant, closed_issue, project, webhook_opts);
		if (!created.ok) throw created.error;

		expect(created.value.task.progress).toBe("COMPLETED");
		const kinds = (await events_for(db, created.value.task.id)).map((e) => e.kind);
		expect(kinds).toEqual(["task.created", "task.completed"]);
	});

	test("complete_on released closes the issue without completing the task", async () => {
		const db = create_test_db();
		const { installation, project } = await seed_mapped_project(db, {});
		const tenant = { installation_id: installation.installation_id, user_id: installation.user_id ?? "" };
		const issue = make_issue({ repo_id: 4104, number: 6 });

		const created = await upsert_mirror(db, tenant, issue, project, webhook_opts);
		if (!created.ok) throw created.error;
		const task_id = created.value.task.id;

		await db.update(task_issue).set({ complete_on: "released" }).where(eq(task_issue.task_id, task_id));

		const closed_issue = make_issue({ ...issue, state: "closed", gh_updated_at: "2026-12-14T11:00:00Z" });
		const closed = await upsert_mirror(db, tenant, closed_issue, project, webhook_opts);
		if (!closed.ok) throw closed.error;

		expect(closed.value.task.progress).toBe("UNSTARTED");
		expect((await mirror_of(db, task_id))?.state).toBe("closed");
		const kinds = (await events_for(db, task_id)).map((e) => e.kind);
		expect(kinds).not.toContain("task.completed");
	});

	test("reopen goes through the engine with actor github", async () => {
		const db = create_test_db();
		const { installation, project } = await seed_mapped_project(db, {});
		const tenant = { installation_id: installation.installation_id, user_id: installation.user_id ?? "" };
		const issue = make_issue({ repo_id: 4105, number: 7 });

		const created = await upsert_mirror(db, tenant, issue, project, webhook_opts);
		if (!created.ok) throw created.error;
		const task_id = created.value.task.id;

		// Fixture: the task was completed by POLICY (the engine's other reopenable
		// completion). The github-completion → github-reopen chain itself needs
		// task 1.4's via_for/reopen change and is covered there; this test pins
		// the mirror's reopen path to the engine either way.
		await db.update(task).set({ progress: "COMPLETED", completed_via: "policy" }).where(eq(task.id, task_id));
		await db.update(task_issue).set({ state: "closed" }).where(eq(task_issue.task_id, task_id));

		const reopened_issue = make_issue({ ...issue, state: "open", gh_updated_at: "2026-12-14T12:00:00Z" });
		const reopened = await upsert_mirror(db, tenant, reopened_issue, project, webhook_opts);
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
		const tenant = { installation_id: installation.installation_id, user_id: installation.user_id ?? "" };
		const issue = make_issue({ repo_id: 4201, number: 9, gh_updated_at: "2026-12-14T10:00:00Z" });
		const created = await upsert_mirror(db, tenant, issue, project, webhook_opts);
		if (!created.ok) throw created.error;
		const task_id = created.value.task.id;

		const closed = await upsert_mirror(
			db,
			tenant,
			{ ...issue, state: "closed", gh_updated_at: "2026-12-14T11:00:00Z" },
			project,
			webhook_opts,
		);
		if (!closed.ok) throw closed.error;
		expect(closed.value.task.progress).toBe("COMPLETED");
		expect(closed.value.task.completed_via).toBe("github");

		const reopened = await upsert_mirror(
			db,
			tenant,
			{ ...issue, state: "open", gh_updated_at: "2026-12-14T12:00:00Z" },
			project,
			webhook_opts,
		);
		if (!reopened.ok) throw reopened.error;
		expect(reopened.value.task.id).toBe(task_id);
		expect(reopened.value.task.progress).not.toBe("COMPLETED");
		expect(reopened.value.task.completed_via).toBeNull();
	});

	test("delete_mirror on an unknown issue writes nothing", async () => {
		const db = create_test_db();
		const deleted = await delete_mirror(db, { installation_id: 1, repo_id: 4199, number: 99 });
		expect(deleted.ok).toBe(true);
		expect(deleted.value).toBeNull();
	});

	test("a filed_via option is recorded on the created mirror (AD-25)", async () => {
		const db = create_test_db();
		const { installation, project } = await seed_mapped_project(db, {});
		const tenant = { installation_id: installation.installation_id, user_id: installation.user_id ?? "" };
		const opts: MirrorUpsertOptions = { origin: "backfill", create_cap: 30, filed_via: "user" };
		const created = await upsert_mirror(db, tenant, make_issue({ repo_id: 4106, number: 21 }), project, opts);
		if (!created.ok) throw created.error;
		expect((await mirror_of(db, created.value.task.id))?.filed_via).toBe("user");
	});
});

// ---------------------------------------------------------------------------
// AD-22 — tenant binding: mismatch, supersede, re-attach
// ---------------------------------------------------------------------------

describe("upsert_mirror — tenant binding (AD-22/H2)", () => {
	test("NEGATIVE: a foreign project returns tenant_mismatch and writes nothing", async () => {
		const db = create_test_db();
		const { installation } = await seed_mapped_project(db, {});
		const foreign = await seed_mapped_project(db, {});
		const tenant = { installation_id: installation.installation_id, user_id: installation.user_id ?? "" };

		const result = await upsert_mirror(
			db,
			tenant,
			make_issue({ repo_id: 4300, number: 1 }),
			foreign.project,
			webhook_opts,
		);
		expect(result.ok).toBe(false);
		if (result.ok) throw result.error;
		expect(result.error.kind).toBe("tenant_mismatch");
		expect(await active_mirrors(db, 4300)).toHaveLength(0);
	});

	test("tenant B's event supersedes A's active mirror: A detaches with its title intact, B gets its own", async () => {
		const db = create_test_db();
		const a = await seed_mapped_project(db, { repo_id: 4301 });
		const b = await seed_mapped_project(db, { repo_id: 4301 });
		const issue = make_issue({ repo_id: 4301, number: 5, title: "A's original title" });

		const a_tenant = { installation_id: a.installation.installation_id, user_id: a.installation.user_id ?? "" };
		const b_tenant = { installation_id: b.installation.installation_id, user_id: b.installation.user_id ?? "" };

		const a_mirror = await upsert_mirror(db, a_tenant, issue, a.project, webhook_opts);
		if (!a_mirror.ok) throw a_mirror.error;
		const a_task_id = a_mirror.value.task.id;

		// B's edited event for the same issue number
		const b_result = await upsert_mirror(
			db,
			b_tenant,
			{ ...issue, title: "B's event title", gh_updated_at: "2026-12-14T11:00:00Z" },
			b.project,
			webhook_opts,
		);
		if (!b_result.ok) throw b_result.error;
		expect(b_result.value.kind).toBe("superseded_created");
		const b_task_id = b_result.value.task.id;

		// A's row detached, its task keeps the last title A's mirror wrote and unlocks
		const a_after = await mirror_of(db, a_task_id);
		expect(a_after?.detached_at).not.toBeNull();
		expect(a_after?.installation_id).toBe(a.installation.installation_id);
		expect((await task_of(db, a_task_id))?.title).toBe("A's original title");

		// exactly one ACTIVE mirror for the slot, bound to B
		const active = await active_mirrors(db, 4301);
		expect(active).toHaveLength(1);
		expect(active[0]?.installation_id).toBe(b.installation.installation_id);
		expect(active[0]?.task_id).toBe(b_task_id);
		expect((await task_of(db, b_task_id))?.title).toBe("B's event title");
	});

	test("B's issues.deleted never deletes A's task", async () => {
		const db = create_test_db();
		const a = await seed_mapped_project(db, { repo_id: 4302 });
		const b = await seed_mapped_project(db, { repo_id: 4302 });
		const issue = make_issue({ repo_id: 4302, number: 3 });

		const a_tenant = { installation_id: a.installation.installation_id, user_id: a.installation.user_id ?? "" };
		const b_tenant = { installation_id: b.installation.installation_id, user_id: b.installation.user_id ?? "" };
		const a_mirror = await upsert_mirror(db, a_tenant, issue, a.project, webhook_opts);
		if (!a_mirror.ok) throw a_mirror.error;
		const a_task_id = a_mirror.value.task.id;

		await upsert_mirror(
			db,
			b_tenant,
			{ ...issue, title: "B now", gh_updated_at: "2026-12-14T11:00:00Z" },
			b.project,
			webhook_opts,
		);

		// B's delete carries ONLY B's installation predicate — A's (detached)
		// mirror and its task are untouched. The delete soft-deletes the TASK
		// behind B's own active binding; the binding row itself stays.
		const b_delete = await delete_mirror(db, { installation_id: b_tenant.installation_id, repo_id: 4302, number: 3 });
		expect(b_delete.ok).toBe(true);
		const active_after = await active_mirrors(db, 4302);
		// only B's (deleted-task) row remains active; A's row is detached
		expect(active_after).toHaveLength(1);
		expect(active_after[0]?.installation_id).toBe(b_tenant.installation_id);
		expect((await mirror_of(db, a_task_id))?.detached_at).not.toBeNull();
		expect((await task_of(db, a_task_id))?.deleted).toBe(false);
		expect((await task_of(db, a_task_id))?.title).toBe(issue.title);
	});

	test("same owner re-attach: the newest detached row revives with GitHub's values (no duplicate task)", async () => {
		const db = create_test_db();
		const { installation, project } = await seed_mapped_project(db, { repo_id: 4303 });
		const tenant = { installation_id: installation.installation_id, user_id: installation.user_id ?? "" };
		const issue = make_issue({ repo_id: 4303, number: 8, title: "Original" });

		const created = await upsert_mirror(db, tenant, issue, project, webhook_opts);
		if (!created.ok) throw created.error;
		const task_id = created.value.task.id;

		// uninstall detaches
		const detached = await detach_mirrors(db, { installation_id: tenant.installation_id });
		if (!detached.ok) throw detached.error;
		expect(detached.value.detached).toBe(1);

		// reinstall (same owner): the event re-attaches and applies the update
		const reinstalled = await upsert_mirror(
			db,
			tenant,
			{ ...issue, title: "Edited while detached", gh_updated_at: "2026-12-14T12:00:00Z" },
			project,
			webhook_opts,
		);
		if (!reinstalled.ok) throw reinstalled.error;
		expect(reinstalled.value.kind).toBe("reattached");
		// same task, no duplicate
		expect(reinstalled.value.task.id).toBe(task_id);
		expect(await active_mirrors(db, 4303)).toHaveLength(1);
		expect((await task_of(db, task_id))?.title).toBe("Edited while detached");
		// GitHub-owned fields re-locked
		expect((await mirror_of(db, task_id))?.detached_at).toBeNull();
	});

	test("a detached row in a DIFFERENT project stays detached; the new project gets a fresh mirror", async () => {
		const db = create_test_db();
		const owner = await seed_user(db);
		const installation = await seed_installation(db, { user_id: owner.id });
		const tenant = { installation_id: installation.installation_id, user_id: owner.id };
		const project_a = await seed_project(db, owner.id);
		const project_b = await seed_project(db, owner.id);
		const issue = make_issue({ repo_id: 4304, number: 4 });

		const first = await upsert_mirror(db, tenant, issue, project_a, webhook_opts);
		if (!first.ok) throw first.error;
		expect(first.value.task.project_id).toBe(project_a.id);

		// the repo remaps to project B and the old binding detaches (as a
		// rebinding/uninstall would); the next event must NOT revive the row
		// whose task lives in project A
		await detach_mirrors(db, { installation_id: tenant.installation_id });

		const second = await upsert_mirror(db, tenant, issue, project_b, webhook_opts);
		if (!second.ok) throw second.error;
		// a fresh mirror in the CURRENTLY mapped project
		expect(second.value.kind).toBe("created");
		expect(second.value.task.id).not.toBe(first.value.task.id);
		expect(second.value.task.project_id).toBe(project_b.id);
		// the detached row stays detached, still in project A
		const old_row = await mirror_of(db, first.value.task.id);
		expect(old_row?.detached_at).not.toBeNull();
		expect((await task_of(db, first.value.task.id))?.project_id).toBe(project_a.id);
	});

	test("re-attach never re-binds a task the tenant no longer owns", async () => {
		const db = create_test_db();
		const owner = await seed_user(db);
		const stranger = await seed_user(db);
		const installation = await seed_installation(db, { user_id: owner.id });
		const tenant = { installation_id: installation.installation_id, user_id: owner.id };
		const project = await seed_project(db, owner.id);
		const issue = make_issue({ repo_id: 4306, number: 5 });

		const first = await upsert_mirror(db, tenant, issue, project, webhook_opts);
		if (!first.ok) throw first.error;
		await detach_mirrors(db, { installation_id: tenant.installation_id });
		await db.update(task).set({ owner_id: stranger.id }).where(eq(task.id, first.value.task.id));

		const again = await upsert_mirror(db, tenant, issue, project, webhook_opts);
		if (!again.ok) throw again.error;
		expect(again.value.kind).not.toBe("reattached");
		expect(again.value.task.id).not.toBe(first.value.task.id);
		expect(again.value.task.owner_id).toBe(owner.id);
		const old_row = await mirror_of(db, first.value.task.id);
		expect(old_row?.detached_at).not.toBeNull();
		expect((await task_of(db, first.value.task.id))?.owner_id).toBe(stranger.id);
	});

	test("a task deleted behind an active binding is superseded and a fresh mirror is created", async () => {
		const db = create_test_db();
		const { installation, project } = await seed_mapped_project(db, { repo_id: 4305 });
		const tenant = { installation_id: installation.installation_id, user_id: installation.user_id ?? "" };
		const issue = make_issue({ repo_id: 4305, number: 11 });

		const created = await upsert_mirror(db, tenant, issue, project, webhook_opts);
		if (!created.ok) throw created.error;
		const old_task = created.value.task.id;
		const removed = await delete_task(db, old_task, tenant.user_id, "api");
		if (!removed.ok) throw new Error(removed.error.kind);

		const closed = make_issue({ ...issue, state: "closed", gh_updated_at: "2026-12-14T11:00:00Z" });
		const again = await upsert_mirror(db, tenant, closed, project, webhook_opts);
		if (!again.ok) throw again.error;
		// fresh mirror, fresh (already-completed) task — the deleted one stays deleted
		expect(again.value.kind).toBe("superseded_created");
		expect(again.value.task.id).not.toBe(old_task);
		expect(again.value.task.progress).toBe("COMPLETED");
		expect((await task_of(db, old_task))?.deleted).toBe(true);
	});
});

// ---------------------------------------------------------------------------
// AD-26 — the per-repo hourly create cap
// ---------------------------------------------------------------------------

const cap_opts = (cap: number): MirrorUpsertOptions => ({ origin: "webhook", create_cap: cap });

describe("upsert_mirror — create cap (AD-26)", () => {
	test("the 31st create in an hour is throttled with throttled_count 1; a backfill create is not", async () => {
		const db = create_test_db();
		const { installation, project } = await seed_mapped_project(db, { repo_id: 4400 });
		const tenant = { installation_id: installation.installation_id, user_id: installation.user_id ?? "" };
		await seed_repo_sync(db, { installation_id: tenant.installation_id, repo: "acme/widgets", repo_id: 4400 });

		for (let n = 1; n <= 30; n++) {
			const result = await upsert_mirror(db, tenant, make_issue({ repo_id: 4400, number: n }), project, cap_opts(30));
			if (!result.ok) throw result.error;
			expect(result.value.kind).toBe("created");
		}
		const over = await upsert_mirror(db, tenant, make_issue({ repo_id: 4400, number: 31 }), project, cap_opts(30));
		if (!over.ok) throw over.error;
		expect(over.value).toEqual({ kind: "throttled" });
		// no task and no event for the throttled issue
		expect(await active_mirrors(db, 4400)).toHaveLength(30);

		const budget = await sync_row(db, 4400);
		expect(budget?.mirror_window_count).toBe(30);
		expect(budget?.throttled_count).toBe(1);

		// updates to existing mirrors are never throttled
		const update = await upsert_mirror(
			db,
			tenant,
			make_issue({ repo_id: 4400, number: 1, title: "Edited", gh_updated_at: "2026-12-14T11:00:00Z" }),
			project,
			cap_opts(30),
		);
		if (!update.ok) throw update.error;
		expect(update.value.kind).toBe("updated");

		// backfill creates are exempt
		const backfilled = await upsert_mirror(db, tenant, make_issue({ repo_id: 4400, number: 32 }), project, {
			origin: "backfill",
			create_cap: 30,
		});
		if (!backfilled.ok) throw backfilled.error;
		expect(backfilled.value.kind).toBe("created");
	});

	test("the window rolls after an hour", async () => {
		const db = create_test_db();
		const { installation, project } = await seed_mapped_project(db, { repo_id: 4401 });
		const tenant = { installation_id: installation.installation_id, user_id: installation.user_id ?? "" };
		await seed_repo_sync(db, { installation_id: tenant.installation_id, repo: "acme/widgets", repo_id: 4401 });

		const first = await upsert_mirror(db, tenant, make_issue({ repo_id: 4401, number: 1 }), project, cap_opts(1));
		if (!first.ok) throw first.error;
		expect(first.value.kind).toBe("created");
		const throttled = await upsert_mirror(db, tenant, make_issue({ repo_id: 4401, number: 2 }), project, cap_opts(1));
		if (!throttled.ok) throw throttled.error;
		expect(throttled.value).toEqual({ kind: "throttled" });

		// backdate the window start beyond an hour → the next create rolls it
		const stale_start = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
		await db
			.update(github_repo_sync)
			.set({ mirror_window_start: stale_start })
			.where(eq(github_repo_sync.repo_id, 4401));
		const rolled = await upsert_mirror(db, tenant, make_issue({ repo_id: 4401, number: 3 }), project, cap_opts(1));
		if (!rolled.ok) throw rolled.error;
		expect(rolled.value.kind).toBe("created");
	});

	test("a repo with no sync row yet binds one and consumes its first slot", async () => {
		const db = create_test_db();
		const { installation, project } = await seed_mapped_project(db, {});
		const tenant = { installation_id: installation.installation_id, user_id: installation.user_id ?? "" };

		const created = await upsert_mirror(db, tenant, make_issue({ repo_id: 4402, number: 1 }), project, cap_opts(1));
		if (!created.ok) throw created.error;
		expect(created.value.kind).toBe("created");
		const budget = await sync_row(db, 4402);
		expect(budget?.mirror_window_count).toBe(1);
		const throttled = await upsert_mirror(db, tenant, make_issue({ repo_id: 4402, number: 2 }), project, cap_opts(1));
		if (!throttled.ok) throw throttled.error;
		expect(throttled.value).toEqual({ kind: "throttled" });
	});
});

describe("detach_mirrors", () => {
	test("detaches by installation, keeps the link, and a re-attached mirror writes again", async () => {
		const db = create_test_db();
		const tenant_a = await seed_mapped_project(db, {});
		const tenant_b = await seed_mapped_project(db, {});
		const a_tenant = {
			installation_id: tenant_a.installation.installation_id,
			user_id: tenant_a.installation.user_id ?? "",
		};
		const b_tenant = {
			installation_id: tenant_b.installation.installation_id,
			user_id: tenant_b.installation.user_id ?? "",
		};
		const issue_1 = make_issue({ repo_id: 4200, number: 1 });
		const issue_2 = make_issue({ repo_id: 4201, number: 2 });

		const r1 = await upsert_mirror(db, a_tenant, issue_1, tenant_a.project, webhook_opts);
		const r2 = await upsert_mirror(db, a_tenant, issue_2, tenant_a.project, webhook_opts);
		const r3 = await upsert_mirror(
			db,
			b_tenant,
			make_issue({ repo_id: 4202, number: 3 }),
			tenant_b.project,
			webhook_opts,
		);
		if (!r1.ok) throw r1.error;
		if (!r2.ok) throw r2.error;
		if (!r3.ok) throw r3.error;

		const detached = await detach_mirrors(db, { installation_id: a_tenant.installation_id });
		if (!detached.ok) throw detached.error;
		expect(detached.value.detached).toBe(2);

		// the mirror rows keep their issue links — nothing is deleted
		const mirror_1 = await mirror_of(db, r1.value.task.id);
		expect(mirror_1?.detached_at).not.toBeNull();
		expect(mirror_1?.url).toBe(issue_1.url);

		// the same owner's later event RE-ATTACHES (AD-22): GitHub-owned fields
		// re-lock and take GitHub's values
		const later = make_issue({
			...issue_1,
			title: "Should re-attach",
			gh_updated_at: "2026-12-14T23:00:00Z",
		});
		const after = await upsert_mirror(db, a_tenant, later, tenant_a.project, webhook_opts);
		if (!after.ok) throw after.error;
		expect(after.value.kind).toBe("reattached");
		expect(after.value.task.id).toBe(r1.value.task.id);
		expect((await task_of(db, r1.value.task.id))?.title).toBe("Should re-attach");
		expect((await mirror_of(db, r1.value.task.id))?.detached_at).toBeNull();

		// the other tenant's mirror is untouched
		expect((await mirror_of(db, r3.value.task.id))?.detached_at).toBeNull();

		// the transfer-shaped scope (repo + not-this-installation) detaches
		// everyone else's mirrors for that repo
		const by_repo = await detach_mirrors(db, { repo_id: 4202, not_installation_id: b_tenant.installation_id + 1 });
		if (!by_repo.ok) throw by_repo.error;
		expect(by_repo.value.detached).toBe(1);
		expect((await mirror_of(db, r3.value.task.id))?.detached_at).not.toBeNull();

		// detaching the installation again picks up the RE-ATTACHED r1 row —
		// and a second pass is the idempotent no-op
		const twice = await detach_mirrors(db, { installation_id: a_tenant.installation_id });
		if (!twice.ok) throw twice.error;
		expect(twice.value.detached).toBe(1);
		const thrice = await detach_mirrors(db, { installation_id: a_tenant.installation_id });
		if (!thrice.ok) throw thrice.error;
		expect(thrice.value.detached).toBe(0);
	});
});
