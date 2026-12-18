import { beforeAll, describe, expect, test } from "bun:test";
import { Database as BunSqlite } from "bun:sqlite";
import type { Project } from "@devpad/schema";
import { createBunDatabase, migrateBunDatabase } from "@devpad/schema/database/bun";
import { github_installation, project, task, task_issue, task_link, user } from "@devpad/schema/database/schema";
import type { Database } from "@devpad/schema/database/types";
import { eq } from "drizzle-orm";
import { edge_summary_for } from "../../packages/core/src/services/graph/edge-summary.js";
import { project_graph } from "../../packages/core/src/services/graph/project-graph.js";
import { setupIntegration } from "../shared/base-integration-test";
import { createUserSessionCookie } from "../shared/test-utils";
import { with_test_db } from "../shared/test-db";
import { TestDataFactory } from "./factories";
import { TEST_BASE_URL, TEST_USER_ID } from "./setup";

/**
 * devpad inbox task 1.8 — the two read gaps phase 5's demo answers need:
 *
 * - G1: project reads expose the CROSS-project blockers of a project's
 *   tasks (`blocks` edges whose source is a mirrored issue in another
 *   project), as `upstream` on `projects.graph` and `EdgeSummary.upstream`
 *   on the tree wire. Only the caller's own source tasks may appear.
 * - G3: installations carry `manage_url`, and the disconnect response's
 *   `uninstall_url` follows the account type (org installations get the
 *   organizations path).
 *
 * Fixture id ranges: installations 80xx, issue numbers 929xxx (mirror-area
 * suites own 91xxx/920001–5 and 925xxx–928xxx; repo ids 800000+ are the
 * reconcile suites').
 */

const t = setupIntegration();

const REPO = "inbox-fixture/upstream";
const USER_B = "user_upstream_tenant_b";
const USER_B_PROJECT = "project_upstream_tenant_b";

let next_installation_id = 8001;
let next_issue_number = 929001;

type MirrorSpec = {
	state?: "open" | "closed";
	state_reason?: string | null;
	complete_on?: "closed" | "released";
};

const seed_mirror = async (
	db: Database,
	task_id: string,
	spec: MirrorSpec = {},
): Promise<{ repo: string; number: number; url: string }> => {
	const installation_id = next_installation_id++;
	const number = next_issue_number++;
	const url = `https://github.com/${REPO}/issues/${String(number)}`;
	await db.insert(github_installation).values({
		installation_id,
		user_id: TEST_USER_ID,
		account_id: installation_id + 900_000,
		account_login: "tenant-a",
		account_type: "User",
		repository_selection: "all",
		permissions: { issues: "write" },
		claimed_at: new Date().toISOString(),
	});
	await db.insert(task_issue).values({
		task_id,
		installation_id,
		repo_id: 9_290_000 + number,
		repo: REPO,
		number,
		url,
		node_id: `I_${String(installation_id)}`,
		state: spec.state ?? "open",
		state_reason: spec.state_reason ?? null,
		labels: [],
		comments: 0,
		complete_on: spec.complete_on ?? "closed",
		synced_at: new Date().toISOString(),
	});
	return { repo: REPO, number, url };
};

/** A claimed installation of ANY account type for the caller — G3's fixture. */
const seed_claimed_installation = async (
	db: Database,
	account_type: "User" | "Organization",
	account_login: string,
): Promise<number> => {
	const installation_id = next_installation_id++;
	await db.insert(github_installation).values({
		installation_id,
		user_id: TEST_USER_ID,
		account_id: installation_id + 900_000,
		account_login,
		account_type,
		repository_selection: "all",
		permissions: { issues: "write" },
		claimed_at: new Date().toISOString(),
	});
	return installation_id;
};

/** A `blocks` edge with a controlled `created_at` — the basis of `linked_at`. */
const seed_blocks_link = async (db: Database, src_id: string, dst_id: string, created_at?: string): Promise<void> => {
	const values: typeof task_link.$inferInsert = { src_id, dst_id, kind: "blocks" };
	if (created_at !== undefined) values.created_at = created_at;
	await db.insert(task_link).values(values);
};

async function create_task(title: string, project_id: string) {
	const created = await t.client.tasks.create({
		title,
		project_id,
		owner_id: TEST_USER_ID,
		progress: "UNSTARTED",
		priority: "MEDIUM",
	});
	if (!created.ok) throw new Error(`Failed to create task: ${created.error.message}`);
	t.cleanup.registerTask(created.value);
	return created.value.task;
}

async function create_project(title: string): Promise<Project> {
	const created = await t.client.projects.create(TestDataFactory.createRealisticProject());
	if (!created.ok) throw new Error(`Failed to create project ${title}: ${created.error.message}`);
	t.cleanup.registerProject(created.value);
	return created.value;
}

// ---------------------------------------------------------------------------
// G1 — upstream blockers on project reads
// ---------------------------------------------------------------------------

describe("upstream blockers on project reads (devpad-inbox task 1.8, G1)", () => {
	let consumer_project: Project;
	let upstream_project: Project;

	beforeAll(async () => {
		consumer_project = await create_project("upstream consumer");
		upstream_project = await create_project("upstream source");
	});

	test("a cross-project mirror blocks the consumer, with linked_at = the link's created_at", async () => {
		const consumer = await create_task("consumer: cross-project blocker", consumer_project.id);
		const source = await create_task("mirrored source", upstream_project.id);
		const mirror = await with_test_db(async (db) => {
			const seeded = await seed_mirror(db, source.id);
			await seed_blocks_link(db, source.id, consumer.id, "2026-12-10 08:30:00");
			return seeded;
		});

		const graph = await t.client.projects.graph(consumer_project.id);
		expect(graph.ok).toBe(true);
		if (graph.ok) {
			const entries = graph.value.upstream[consumer.id];
			expect(entries).toHaveLength(1);
			expect(entries[0]).toMatchObject({
				task_id: consumer.id,
				repo: mirror.repo,
				number: mirror.number,
				url: mirror.url,
				state: "open",
				state_reason: null,
				complete_on: "closed",
				linked_at: "2026-12-10T08:30:00Z",
			});
		}

		const tree = await t.client.tasks.tree(consumer.id);
		expect(tree.ok).toBe(true);
		if (tree.ok) {
			const summary = tree.value.edge_summary[consumer.id];
			expect(summary.blocked_count).toBe(1);
			expect(summary.upstream).toHaveLength(1);
			expect(summary.upstream[0]).toMatchObject({
				repo: mirror.repo,
				number: mirror.number,
				linked_at: "2026-12-10T08:30:00Z",
			});
		}
	});

	test("a same-project mirror stays an ordinary in-project link, never an upstream entry", async () => {
		const consumer = await create_task("consumer: same-project blocker", consumer_project.id);
		const source = await create_task("mirrored same-project source", consumer_project.id);
		await with_test_db(async (db) => {
			await seed_mirror(db, source.id);
			await seed_blocks_link(db, source.id, consumer.id);
		});

		const graph = await t.client.projects.graph(consumer_project.id);
		expect(graph.ok).toBe(true);
		if (graph.ok) expect(graph.value.upstream[consumer.id]).toBeUndefined();
	});

	test("another user's mirrored blocker never appears", async () => {
		const consumer = await create_task("consumer: foreign blocker", consumer_project.id);
		await with_test_db(async (db) => {
			await db.insert(user).values({
				id: USER_B,
				name: "tenant-b",
				email: "upstream-tenant-b@test.example",
				email_verified: new Date().toISOString(),
				image_url: "https://example.com/b.png",
				task_view: "list",
			});
			await db.insert(project).values({
				id: USER_B_PROJECT,
				owner_id: USER_B,
				project_id: USER_B_PROJECT,
				name: USER_B_PROJECT,
				status: "DEVELOPMENT",
				visibility: "PRIVATE",
			});
			const source_b = `task_upstream_b_${consumer.id.slice(-6)}`;
			await db.insert(task).values({
				id: source_b,
				owner_id: USER_B,
				project_id: USER_B_PROJECT,
				title: "tenant-b mirrored source",
				progress: "UNSTARTED",
				visibility: "PRIVATE",
				priority: "MEDIUM",
				kind: "task",
			});
			const installation_id = next_installation_id++;
			await db.insert(github_installation).values({
				installation_id,
				user_id: USER_B,
				account_id: installation_id + 900_000,
				account_login: "tenant-b",
				account_type: "User",
				repository_selection: "all",
				permissions: { issues: "write" },
				claimed_at: new Date().toISOString(),
			});
			const number = next_issue_number++;
			await db.insert(task_issue).values({
				task_id: source_b,
				installation_id,
				repo_id: 9_290_000 + number,
				repo: "tenant-b/widgets",
				number,
				url: `https://github.com/tenant-b/widgets/issues/${String(number)}`,
				node_id: `I_${String(installation_id)}`,
				state: "open",
				labels: [],
				comments: 0,
				synced_at: new Date().toISOString(),
			});
			await seed_blocks_link(db, source_b, consumer.id);
		});

		const graph = await t.client.projects.graph(consumer_project.id);
		expect(graph.ok).toBe(true);
		if (graph.ok) expect(graph.value.upstream[consumer.id]).toBeUndefined();

		const tree = await t.client.tasks.tree(consumer.id);
		expect(tree.ok).toBe(true);
		if (tree.ok) expect(tree.value.edge_summary[consumer.id].upstream).toEqual([]);
	});

	test("a closed released-mode upstream still appears, until its task completes", async () => {
		const consumer = await create_task("consumer: released mode", consumer_project.id);
		const source = await create_task("mirrored released source", upstream_project.id);
		await with_test_db(async (db) => {
			await seed_mirror(db, source.id, { state: "closed", state_reason: "completed", complete_on: "released" });
			await seed_blocks_link(db, source.id, consumer.id);
		});

		const graph = await t.client.projects.graph(consumer_project.id);
		expect(graph.ok).toBe(true);
		if (graph.ok) {
			expect(graph.value.upstream[consumer.id]).toHaveLength(1);
			expect(graph.value.upstream[consumer.id][0]).toMatchObject({
				state: "closed",
				state_reason: "completed",
				complete_on: "released",
			});
		}

		await with_test_db(async (db) => {
			await db.update(task).set({ progress: "COMPLETED" }).where(eq(task.id, source.id));
		});

		const after = await t.client.projects.graph(consumer_project.id);
		expect(after.ok).toBe(true);
		if (after.ok) expect(after.value.upstream[consumer.id]).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// G3 — installation manage_url / uninstall_url
// ---------------------------------------------------------------------------

describe("installation manage_url + uninstall_url (devpad-inbox task 1.8, G3)", () => {
	test("the installations list carries manage_url for user and org installations", async () => {
		const user_installation = await with_test_db((db) => seed_claimed_installation(db, "User", "octo-person"));
		const org_installation = await with_test_db((db) => seed_claimed_installation(db, "Organization", "acme-org"));

		const list = await t.client.github.installations.list();
		expect(list.ok).toBe(true);
		if (!list.ok) return;
		const by_id = new Map(list.value.map((row) => [row.installation_id, row]));
		expect(by_id.get(user_installation)?.manage_url).toBe(
			`https://github.com/settings/installations/${String(user_installation)}`,
		);
		expect(by_id.get(org_installation)?.manage_url).toBe(
			`https://github.com/organizations/acme-org/settings/installations/${String(org_installation)}`,
		);
	});

	test("disconnect answers uninstall_url per account type", async () => {
		// AD-24 (task 6.4): disconnect needs a live browser session — drive it
		// with the session cookie, not the Bearer-key ApiClient.
		const session_cookie = await createUserSessionCookie();
		const disconnect = async (installation_id: number): Promise<{ status: number; body: unknown }> => {
			const response = await fetch(`${TEST_BASE_URL}/github/installations/${String(installation_id)}`, {
				method: "DELETE",
				headers: { cookie: session_cookie },
			});
			const text = await response.text();
			if (text === "") return { status: response.status, body: null };
			const parsed: unknown = JSON.parse(text);
			return { status: response.status, body: parsed };
		};

		const user_installation = await with_test_db((db) => seed_claimed_installation(db, "User", "octo-person"));
		const org_installation = await with_test_db((db) => seed_claimed_installation(db, "Organization", "acme-org"));

		const user_disconnect = await disconnect(user_installation);
		expect(user_disconnect.status).toBe(200);
		const user_body = user_disconnect.body as { uninstall_url?: string };
		expect(user_body.uninstall_url).toBe(`https://github.com/settings/installations/${String(user_installation)}`);

		const org_disconnect = await disconnect(org_installation);
		expect(org_disconnect.status).toBe(200);
		const org_body = org_disconnect.body as { uninstall_url?: string };
		expect(org_body.uninstall_url).toBe(
			`https://github.com/organizations/acme-org/settings/installations/${String(org_installation)}`,
		);
	});
});

// ---------------------------------------------------------------------------
// D1 param budget at scale (bun:sqlite's limit is far above D1's 100, so
// counting `?` placeholders via a prepare shadow is the only chunking proof)
// ---------------------------------------------------------------------------

const count_placeholders = (sql: string): number => sql.split("?").length - 1;

const create_counting_db = (): { counting_db: Database; counts: number[]; max_params: () => number } => {
	const sqlite = new BunSqlite(":memory:");
	migrateBunDatabase(sqlite);
	const counts: number[] = [];
	const raw_prepare = sqlite.prepare.bind(sqlite);
	Object.defineProperty(sqlite, "prepare", {
		value: (sql: string) => {
			counts.push(count_placeholders(sql));
			return raw_prepare(sql);
		},
	});
	return { counting_db: createBunDatabase(sqlite), counts, max_params: () => Math.max(0, ...counts) };
};

describe("upstream reads stay within the D1 param budget (devpad-inbox task 1.8)", () => {
	test("a 150-task consumer project: everything enriched, every statement <=100 bound params", async () => {
		const { counting_db, counts, max_params } = create_counting_db();

		const owner_rows = await counting_db
			.insert(user)
			.values({
				id: "user_upstream_budget",
				name: "budget",
				email: "upstream-budget@test.example",
				email_verified: new Date().toISOString(),
				image_url: "https://example.com/budget.png",
				task_view: "list",
			})
			.returning();
		if (owner_rows.length === 0) throw new Error("budget fixture: user insert returned no row");
		const owner = owner_rows[0];

		const consumer_project_row = `project_upstream_budget_consumer`;
		const upstream_project_row = `project_upstream_budget_source`;
		for (const [id, owner_id] of [
			[consumer_project_row, owner.id],
			[upstream_project_row, owner.id],
		] as const) {
			await counting_db.insert(project).values({
				id,
				owner_id,
				project_id: id,
				name: id,
				status: "DEVELOPMENT",
				visibility: "PRIVATE",
			});
		}
		const installation_id = next_installation_id++;
		await counting_db.insert(github_installation).values({
			installation_id,
			user_id: owner.id,
			account_id: installation_id + 900_000,
			account_login: "tenant-a",
			account_type: "User",
			repository_selection: "all",
			permissions: { issues: "write" },
			claimed_at: new Date().toISOString(),
		});

		const consumer_ids: string[] = [];
		for (let i = 0; i < 150; i++) {
			const consumer_id = `task_upstream_budget_c${String(i)}`;
			const source_id = `task_upstream_budget_s${String(i)}`;
			consumer_ids.push(consumer_id);
			for (const [id, project_id] of [
				[consumer_id, consumer_project_row],
				[source_id, upstream_project_row],
			] as const) {
				await counting_db.insert(task).values({
					id,
					owner_id: owner.id,
					project_id,
					title: `budget task ${id}`,
					progress: "UNSTARTED",
					visibility: "PRIVATE",
					priority: "MEDIUM",
					kind: "task",
				});
			}
			const number = 929_100 + i;
			await counting_db.insert(task_issue).values({
				task_id: source_id,
				installation_id,
				repo_id: 9_290_000 + number,
				repo: REPO,
				number,
				url: `https://github.com/${REPO}/issues/${String(number)}`,
				node_id: `I_budget_${String(i)}`,
				state: "open",
				labels: [],
				comments: 0,
				synced_at: new Date().toISOString(),
			});
			await counting_db.insert(task_link).values({ src_id: source_id, dst_id: consumer_id, kind: "blocks" });
		}

		counts.length = 0;
		const graph = await project_graph(counting_db, { project_id: consumer_project_row, owner_id: owner.id });
		const summary = await edge_summary_for(counting_db, consumer_ids, owner.id);

		expect(graph.ok).toBe(true);
		expect(summary.ok).toBe(true);
		if (graph.ok && summary.ok) {
			for (const id of consumer_ids) {
				expect(graph.value.upstream[id]).toHaveLength(1);
				expect(summary.value[id].upstream).toHaveLength(1);
			}
		}
		expect(max_params()).toBeLessThanOrEqual(100);
		expect(counts.some((count) => count >= 90)).toBe(true);
	});
});
