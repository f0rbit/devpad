/**
 * devpad inbox, task 1.7 (AD-19) — issue + ownership metadata on task reads.
 *
 * Seeded through `with_test_db` (real `user`, `github_installation`,
 * `task_issue` rows; the project/tasks themselves go through the API so the
 * wire shapes are the real ones): an ACTIVE mirror (issue attached, fields
 * locked), a DETACHED mirror (issue link kept, everything unlocked), and a
 * plain unmirrored task. Every read route — list, get, tree, near, ready,
 * `projects.graph` — carries the same `issue` + `locked_fields`.
 *
 * The D1 param-budget proof at 500 tasks lives in
 * `core/services/graph/__tests__/integration/task-issues-budget.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { github_installation, task_issue } from "@devpad/schema/database/schema";
import type { Project, TaskIssueRead, TaskWithDetails } from "@devpad/schema";
import { inArray, eq } from "drizzle-orm";
import { with_test_db } from "../shared/test-db";
import { setupIntegration } from "../shared/base-integration-test";
import { TestDataFactory } from "./factories";
import { TEST_USER_ID } from "./setup";

const t = setupIntegration();

const MIRROR_ISSUE: TaskIssueRead = {
	repo: "octo-lab/widgets",
	number: 42,
	url: "https://github.com/octo-lab/widgets/issues/42",
	state: "open",
	state_reason: null,
	labels: ["bug", "help wanted"],
	comments: 3,
	author_login: "octo-author",
	trusted_author: false,
	complete_on: "closed",
	autonomy: "notify",
	detached: false,
};

const DETACHED_ISSUE: TaskIssueRead = {
	repo: "octo-lab/widgets",
	number: 7,
	url: "https://github.com/octo-lab/widgets/issues/7",
	state: "closed",
	state_reason: "completed",
	labels: [],
	comments: 0,
	author_login: null,
	trusted_author: false,
	complete_on: "released",
	autonomy: "notify",
	detached: true,
};

let installation_id = 0;
let repo_id = 0;
let mirror_project: Project;
let mirror_task_id = "";
let detached_task_id = "";
let plain_task_id = "";
let child_task_id = "";

beforeAll(async () => {
	installation_id = 45_000_000 + Math.floor(Math.random() * 100_000);
	repo_id = 90_000_000 + Math.floor(Math.random() * 100_000);

	const created = await t.client.projects.create(TestDataFactory.createRealisticProject());
	if (!created.ok) throw new Error(`Failed to create project: ${created.error.message}`);
	t.cleanup.registerProject(created.value);
	mirror_project = created.value;

	const mirror = await t.client.tasks.create({
		title: "fix the widget flange (mirrored)",
		description: "Mirrored from octo-lab/widgets#42",
		project_id: mirror_project.id,
		owner_id: TEST_USER_ID,
		progress: "UNSTARTED",
	});
	if (!mirror.ok) throw new Error(`Failed to create mirrored task: ${mirror.error.message}`);
	t.cleanup.registerTask(mirror.value);
	mirror_task_id = mirror.value.task.id;

	const detached = await t.client.tasks.create({
		title: "old detached mirror",
		project_id: mirror_project.id,
		owner_id: TEST_USER_ID,
		progress: "UNSTARTED",
	});
	if (!detached.ok) throw new Error(`Failed to create detached task: ${detached.error.message}`);
	t.cleanup.registerTask(detached.value);
	detached_task_id = detached.value.task.id;

	const plain = await t.client.tasks.create({
		title: "plain devpad task",
		project_id: mirror_project.id,
		owner_id: TEST_USER_ID,
		progress: "UNSTARTED",
	});
	if (!plain.ok) throw new Error(`Failed to create plain task: ${plain.error.message}`);
	t.cleanup.registerTask(plain.value);
	plain_task_id = plain.value.task.id;

	const child = await t.client.tasks.create({
		title: "child of the mirrored task",
		project_id: mirror_project.id,
		owner_id: TEST_USER_ID,
		parent_id: mirror_task_id,
		progress: "UNSTARTED",
	});
	if (!child.ok) throw new Error(`Failed to create child task: ${child.error.message}`);
	t.cleanup.registerTask(child.value);
	child_task_id = child.value.task.id;

	await with_test_db(async (db) => {
		await db.insert(github_installation).values({
			installation_id,
			user_id: TEST_USER_ID,
			account_id: 7_000_000,
			account_login: "octo-user",
			account_type: "User",
			repository_selection: "all",
			permissions: { issues: "write", contents: "read" },
			claimed_at: new Date().toISOString(),
		});
		await db.insert(task_issue).values({
			task_id: mirror_task_id,
			installation_id,
			repo_id,
			repo: MIRROR_ISSUE.repo,
			number: MIRROR_ISSUE.number,
			url: MIRROR_ISSUE.url,
			node_id: "I_kwDOABC123",
			state: MIRROR_ISSUE.state,
			state_reason: MIRROR_ISSUE.state_reason,
			labels: MIRROR_ISSUE.labels,
			author_login: MIRROR_ISSUE.author_login,
			comments: MIRROR_ISSUE.comments,
			complete_on: MIRROR_ISSUE.complete_on,
			synced_at: new Date().toISOString(),
		});
		await db.insert(task_issue).values({
			task_id: detached_task_id,
			installation_id,
			repo_id,
			repo: DETACHED_ISSUE.repo,
			number: DETACHED_ISSUE.number,
			url: DETACHED_ISSUE.url,
			node_id: "I_kwDOABC456",
			state: DETACHED_ISSUE.state,
			state_reason: DETACHED_ISSUE.state_reason,
			labels: DETACHED_ISSUE.labels,
			author_login: DETACHED_ISSUE.author_login,
			comments: DETACHED_ISSUE.comments,
			complete_on: DETACHED_ISSUE.complete_on,
			detached_at: new Date().toISOString(),
			synced_at: new Date().toISOString(),
		});
	});
});

// The mirror rows are DB-seeded (the cleanup manager only knows API-created
// resources): drop them BEFORE the tasks are deleted, or the task_issue FK
// blocks cleanup's task deletion (FKs are ON, matching D1).
afterAll(async () => {
	await with_test_db(async (db) => {
		await db.delete(task_issue).where(inArray(task_issue.task_id, [mirror_task_id, detached_task_id]));
		await db.delete(github_installation).where(eq(github_installation.installation_id, installation_id));
	});
});

/** Structural view of anything carrying the ownership facts (wrapper or enriched row). */
type Ownable = { issue: TaskIssueRead | null; locked_fields: string[] };

function expectActiveMirror(item: Ownable): void {
	expect(item.issue).toEqual(MIRROR_ISSUE);
	expect(item.locked_fields).toEqual(["title", "description"]);
}

function expectDetachedMirror(item: Ownable): void {
	expect(item.issue).toEqual(DETACHED_ISSUE);
	expect(item.locked_fields).toEqual([]);
}

function expectPlain(item: Ownable): void {
	expect(item.issue).toBeNull();
	expect(item.locked_fields).toEqual([]);
}

describe("issue + ownership metadata on task reads (task 1.7)", () => {
	test("GET /tasks?project (list) carries issue + locked_fields", async () => {
		const listed = await t.client.tasks.getByProject(mirror_project.id);
		expect(listed.ok).toBe(true);
		if (!listed.ok) return;

		const by_id = (id: string): TaskWithDetails => {
			const found = listed.value.find((item) => item.task.id === id);
			if (!found) throw new Error(`task ${id} missing from the project list`);
			return found;
		};
		expectActiveMirror(by_id(mirror_task_id));
		expectDetachedMirror(by_id(detached_task_id));
		expectPlain(by_id(plain_task_id));
		expectPlain(by_id(child_task_id));
	});

	test("GET /tasks?id (get) carries issue + locked_fields", async () => {
		const mirror = await t.client.tasks.find(mirror_task_id);
		expect(mirror.ok).toBe(true);
		if (!mirror.ok || !mirror.value) return;
		expectActiveMirror(mirror.value);

		const detached = await t.client.tasks.find(detached_task_id);
		expect(detached.ok).toBe(true);
		if (!detached.ok || !detached.value) return;
		expectDetachedMirror(detached.value);

		const plain = await t.client.tasks.find(plain_task_id);
		expect(plain.ok).toBe(true);
		if (!plain.ok || !plain.value) return;
		expectPlain(plain.value);
	});

	test("GET /tasks/:id/tree carries issue + locked_fields on root AND descendants", async () => {
		const tree = await t.client.tasks.tree(mirror_task_id);
		expect(tree.ok).toBe(true);
		if (!tree.ok) return;
		expectActiveMirror(tree.value.task);
		const child = tree.value.descendants.find((item) => item.id === child_task_id);
		expect(child).toBeDefined();
		expect(child?.issue).toBeNull();
		expect(child?.locked_fields).toEqual([]);
	});

	test("GET /tasks/:id/near carries issue + locked_fields", async () => {
		const near = await t.client.tasks.near(mirror_task_id);
		expect(near.ok).toBe(true);
		if (!near.ok) return;
		const mirror = near.value.tasks.find((item) => item.id === mirror_task_id);
		expect(mirror).toBeDefined();
		expect(mirror?.issue).toEqual(MIRROR_ISSUE);
		expect(mirror?.locked_fields).toEqual(["title", "description"]);
	});

	test("GET /tasks/ready carries issue + locked_fields", async () => {
		// `ready` is leaf-only: the mirrored parent has an open child, so the
		// active-mirror case rides a mirror bound to the (leaf) child instead.
		await with_test_db(async (db) => {
			await db.insert(task_issue).values({
				task_id: child_task_id,
				installation_id,
				repo_id,
				repo: MIRROR_ISSUE.repo,
				number: 43,
				url: "https://github.com/octo-lab/widgets/issues/43",
				node_id: "I_kwDOABC789",
				state: "open",
				state_reason: null,
				labels: [],
				author_login: "octo-author",
				comments: 0,
				complete_on: "closed",
				synced_at: new Date().toISOString(),
			});
		});
		try {
			const ready = await t.client.tasks.ready({ project_id: mirror_project.id });
			expect(ready.ok).toBe(true);
			if (!ready.ok) return;
			const parent = ready.value.items.find((item) => item.id === mirror_task_id);
			const mirror = ready.value.items.find((item) => item.id === child_task_id);
			const detached = ready.value.items.find((item) => item.id === detached_task_id);
			const plain = ready.value.items.find((item) => item.id === plain_task_id);
			expect(parent).toBeUndefined();
			expect(mirror).toBeDefined();
			expect(detached).toBeDefined();
			expect(plain).toBeDefined();
			expect(mirror?.issue?.number).toBe(43);
			expect(mirror?.locked_fields).toEqual(["title", "description"]);
			expect(detached?.issue).toEqual(DETACHED_ISSUE);
			expect(detached?.locked_fields).toEqual([]);
			expect(plain?.issue).toBeNull();
			expect(plain?.locked_fields).toEqual([]);
		} finally {
			await with_test_db(async (db) => {
				await db.delete(task_issue).where(eq(task_issue.task_id, child_task_id));
			});
		}
	});

	test("GET /projects/:id/graph carries issue + locked_fields (Zod-validated)", async () => {
		const graph_read = await t.client.projects.graph(mirror_project.id);
		expect(graph_read.ok).toBe(true);
		if (!graph_read.ok) return;
		const by_id = (id: string) => graph_read.value.tasks.find((item) => item.id === id);
		const mirror = by_id(mirror_task_id);
		expect(mirror).toBeDefined();
		expect(mirror?.issue).toEqual(MIRROR_ISSUE);
		expect(mirror?.locked_fields).toEqual(["title", "description"]);
		expect(by_id(detached_task_id)?.issue).toEqual(DETACHED_ISSUE);
		expect(by_id(plain_task_id)?.issue).toBeNull();
	});
});

// AD-16 — `trusted_author` is the server's decision (the CLI's auto gate
// reads it verbatim). The integration server's App slug is `devpad-dev`.
describe("trusted_author on mirrored issues (AD-16)", () => {
	const CASES: Array<{ name: string; association: string | null; login: string; trusted: boolean }> = [
		{ name: "OWNER", association: "OWNER", login: "octo-owner", trusted: true },
		{ name: "MEMBER", association: "MEMBER", login: "octo-member", trusted: true },
		{ name: "COLLABORATOR", association: "COLLABORATOR", login: "octo-collab", trusted: true },
		{ name: "CONTRIBUTOR", association: "CONTRIBUTOR", login: "octo-contrib", trusted: false },
		{ name: "NONE", association: "NONE", login: "octo-stranger", trusted: false },
		{ name: "missing association, stranger", association: null, login: "octo-stranger", trusted: false },
		{ name: "the devpad App bot", association: "NONE", login: "devpad-dev[bot]", trusted: true },
		{ name: "the App bot, case-insensitive", association: null, login: "DevPad-Dev[bot]", trusted: true },
		{ name: "another App's bot", association: "NONE", login: "dependabot[bot]", trusted: false },
	];

	test("every association/login case is decided server-side, on get and list reads", async () => {
		const seeded: Array<{ task_id: string; expected: boolean; name: string }> = [];
		try {
			for (const [index, tc] of CASES.entries()) {
				const created = await t.client.tasks.create({
					title: `trust case ${tc.name}`,
					project_id: mirror_project.id,
					owner_id: TEST_USER_ID,
					progress: "UNSTARTED",
				});
				if (!created.ok) throw new Error(`Failed to create task: ${created.error.message}`);
				t.cleanup.registerTask(created.value);
				const task_id = created.value.task.id;
				await with_test_db(async (db) => {
					await db.insert(task_issue).values({
						task_id,
						installation_id,
						repo_id,
						repo: "octo-lab/widgets",
						number: 900 + index,
						url: `https://github.com/octo-lab/widgets/issues/${String(900 + index)}`,
						node_id: `I_trust_${String(index)}`,
						state: "open",
						state_reason: null,
						labels: [],
						author_login: tc.login,
						author_association: tc.association,
						comments: 0,
						complete_on: "closed",
						synced_at: new Date().toISOString(),
					});
				});
				seeded.push({ task_id, expected: tc.trusted, name: tc.name });
			}

			for (const row of seeded) {
				const found = await t.client.tasks.find(row.task_id);
				expect(found.ok).toBe(true);
				if (!found.ok || !found.value) continue;
				expect([row.name, found.value.issue?.trusted_author]).toEqual([row.name, row.expected]);
			}

			const listed = await t.client.tasks.getByProject(mirror_project.id);
			expect(listed.ok).toBe(true);
			if (!listed.ok) return;
			for (const row of seeded) {
				const item = listed.value.find((candidate) => candidate.task.id === row.task_id);
				expect([row.name, item?.issue?.trusted_author]).toEqual([row.name, row.expected]);
			}
		} finally {
			await with_test_db(async (db) => {
				await db.delete(task_issue).where(
					inArray(
						task_issue.task_id,
						seeded.map((row) => row.task_id),
					),
				);
			});
		}
	});
});
