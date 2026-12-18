/**
 * devpad-inbox (task 2.4, AD-13) — `record_release` at the service layer:
 * idempotent `(repo_id, tag)` upsert, prerelease recording, the
 * `complete_on:"released"` completion sweep, and its project/tenant scope.
 * Fast DB-level counterpart to `tests/integration/github-release.test.ts`'s
 * signed-webhook coverage.
 */
import { describe, expect, test } from "bun:test";
import type { Project } from "@devpad/schema";
import type { GithubInstallation } from "@devpad/schema";
import type { Database } from "@devpad/schema/database/types";
import { project_release, task, task_issue } from "@devpad/schema/database/schema";
import { and, eq } from "drizzle-orm";
import { upsert_mirror } from "../mirror.js";
import { record_release, type ReleaseInput } from "../releases.js";
import { create_test_db, make_issue, seed_mapped_project, webhook_opts } from "./helpers.js";

const T_CLOSE = "2026-12-15T11:00:00Z";
const T_LATE = "2026-12-15T12:00:00Z";
const T_EARLY = "2026-12-15T09:00:00Z";

const input = (overrides: Partial<ReleaseInput> = {}): ReleaseInput => ({
	repo_id: 4100,
	tag: "v1.0.0",
	name: "Release v1.0.0",
	published_at: T_LATE,
	prerelease: false,
	target_commitish: "main",
	...overrides,
});

/** Mirrors + closes a `released`-mode issue through the real mirror path, returning the seed's installation/project. */
const seed_closed_released_mirror = async (
	db: Database,
	repo_id: number,
	number: number,
): Promise<{ task_id: string; installation: GithubInstallation; project: Project }> => {
	const { installation, project } = await seed_mapped_project(db, { repo_id });
	const tenant = { installation_id: installation.installation_id, user_id: installation.user_id ?? "" };
	const opened = await upsert_mirror(db, tenant, make_issue({ repo_id, number }), project, webhook_opts);
	if (!opened.ok) throw opened.error;
	if (opened.value.kind !== "created") throw new Error("expected a fresh mirror");
	const task_id = opened.value.task.id;
	await db.update(task_issue).set({ complete_on: "released" }).where(eq(task_issue.task_id, task_id));
	const closed = await upsert_mirror(
		db,
		tenant,
		make_issue({ repo_id, number, state: "closed", state_reason: "completed", gh_updated_at: T_CLOSE }),
		project,
		webhook_opts,
	);
	if (!closed.ok) throw closed.error;
	return { task_id, installation, project };
};

const task_of = async (db: Database, task_id: string) => {
	const rows = await db.select().from(task).where(eq(task.id, task_id));
	return rows[0] ?? null;
};

const releases_of = async (db: Database, repo_id: number) =>
	db.select().from(project_release).where(eq(project_release.repo_id, repo_id));

describe("record_release", () => {
	test("completes due released-mode mirrors and records the release", async () => {
		const db = create_test_db();
		const { task_id, installation, project } = await seed_closed_released_mirror(db, 4100, 12);

		const result = await record_release(db, installation, project, input());
		if (!result.ok) throw result.error;
		expect(result.value.created).toBe(true);
		expect(result.value.completed_task_ids).toEqual([task_id]);
		expect((await task_of(db, task_id))?.progress).toBe("COMPLETED");
		expect((await task_of(db, task_id))?.completed_via).toBe("github");

		const rows = await releases_of(db, 4100);
		expect(rows).toHaveLength(1);
		expect(rows[0].project_id).toBe(project.id);
		expect(rows[0].installation_id).toBe(installation.installation_id);
		expect(rows[0].prerelease).toBe(false);
	});

	test("a duplicate (repo_id, tag) is an idempotent no-op", async () => {
		const db = create_test_db();
		const { task_id, installation, project } = await seed_closed_released_mirror(db, 4100, 12);
		const first = await record_release(db, installation, project, input());
		if (!first.ok) throw first.error;
		expect(first.value.completed_task_ids).toEqual([task_id]);

		const second = await record_release(db, installation, project, input());
		if (!second.ok) throw second.error;
		expect(second.value.created).toBe(false);
		expect(second.value.release_id).toBe(first.value.release_id);
		// the sweep re-runs harmlessly: the task is already COMPLETED
		expect(second.value.completed_task_ids).toEqual([]);
		expect(await releases_of(db, 4100)).toHaveLength(1);
	});

	test("a prerelease is recorded but completes nothing", async () => {
		const db = create_test_db();
		const { task_id, installation, project } = await seed_closed_released_mirror(db, 4100, 12);

		const result = await record_release(db, installation, project, input({ tag: "v2.0.0-rc.1", prerelease: true }));
		if (!result.ok) throw result.error;
		expect(result.value.created).toBe(true);
		expect(result.value.completed_task_ids).toEqual([]);
		expect((await task_of(db, task_id))?.progress).toBe("UNSTARTED");
		expect(await releases_of(db, 4100)).toHaveLength(1);
	});

	test("a release published before the close completes nothing", async () => {
		const db = create_test_db();
		const { task_id, installation, project } = await seed_closed_released_mirror(db, 4100, 12);

		const result = await record_release(db, installation, project, input({ published_at: T_EARLY }));
		if (!result.ok) throw result.error;
		expect(result.value.completed_task_ids).toEqual([]);
		expect((await task_of(db, task_id))?.progress).toBe("UNSTARTED");

		// the next release (after the close) completes it
		const later = await record_release(db, installation, project, input({ tag: "v1.0.1" }));
		if (!later.ok) throw later.error;
		expect(later.value.completed_task_ids).toEqual([task_id]);
	});

	test("later activity on a closed issue does not move its close time", async () => {
		const db = create_test_db();
		const { task_id, installation, project } = await seed_closed_released_mirror(db, 4100, 12);
		const row = (await db.select().from(task_issue).where(eq(task_issue.task_id, task_id)))[0];
		expect(row.closed_at).toBe(T_CLOSE);

		// a comment sync AFTER the release time bumps gh_updated_at, not closed_at
		const bumped = await upsert_mirror(
			db,
			{ installation_id: installation.installation_id, user_id: installation.user_id ?? "" },
			make_issue({
				repo_id: 4100,
				number: 12,
				state: "closed",
				state_reason: "completed",
				comments: 3,
				gh_updated_at: "2026-12-15T13:00:00Z",
			}),
			project,
			webhook_opts,
		);
		if (!bumped.ok) throw bumped.error;

		const result = await record_release(db, installation, project, input());
		if (!result.ok) throw result.error;
		expect(result.value.completed_task_ids).toEqual([task_id]);
	});

	test("a reopened issue clears its close time", async () => {
		const db = create_test_db();
		const { task_id, installation, project } = await seed_closed_released_mirror(db, 4100, 12);
		const reopened = await upsert_mirror(
			db,
			{ installation_id: installation.installation_id, user_id: installation.user_id ?? "" },
			make_issue({ repo_id: 4100, number: 12, state: "open", gh_updated_at: "2026-12-15T11:30:00Z" }),
			project,
			webhook_opts,
		);
		if (!reopened.ok) throw reopened.error;
		const row = (await db.select().from(task_issue).where(eq(task_issue.task_id, task_id)))[0];
		expect(row.closed_at).toBeNull();
	});

	test("another tenant's/project's mirrors are never swept", async () => {
		const db = create_test_db();
		const mine = await seed_closed_released_mirror(db, 4100, 12);
		// a second project+user with mirrors on a DIFFERENT repo
		const other = await seed_closed_released_mirror(db, 4101, 5);

		const result = await record_release(db, mine.installation, mine.project, input());
		if (!result.ok) throw result.error;
		expect(result.value.completed_task_ids).toEqual([mine.task_id]);

		expect((await task_of(db, other.task_id))?.progress).toBe("UNSTARTED");
		// the other tenant's mirror is untouched even though its state matches:
		// the sweep filters `task.project_id` to the mapped project.
		const other_untouched = await db
			.select()
			.from(task_issue)
			.where(and(eq(task_issue.repo_id, 4101), eq(task_issue.number, 5)));
		expect(other_untouched[0].detached_at).toBeNull();
	});

	test("NEGATIVE: a foreign project is tenant_mismatch and records nothing (AD-22)", async () => {
		const db = create_test_db();
		const mine = await seed_closed_released_mirror(db, 4102, 12);
		const other = await seed_closed_released_mirror(db, 4103, 5);

		const result = await record_release(db, mine.installation, other.project, input({ repo_id: 4103 }));
		expect(result.ok).toBe(false);
		if (result.ok) throw result.error;
		expect(result.error.kind).toBe("tenant_mismatch");
		expect(await db.select().from(project_release).where(eq(project_release.repo_id, 4103))).toHaveLength(0);
		expect((await task_of(db, other.task_id))?.progress).toBe("UNSTARTED");
	});
});
