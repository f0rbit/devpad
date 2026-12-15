/**
 * devpad-inbox (task 2.4, AD-13) — `release.published` through the signed
 * webhook: the `project_release` upsert and the `complete_on:"released"`
 * completion sweep.
 *
 * Mirrors are driven through the REAL webhook path (`issues.opened` → flip
 * `complete_on` → `issues.closed`) so the close time under test is the field
 * the release sweep actually compares against — `task_issue.gh_updated_at`,
 * the issue's `updated_at` at the close sync (the mirror records no
 * dedicated `closed_at`).
 *
 * Fixture ids: repos 77xx, installations 926xxx (unused ranges — the mirror
 * suite owns 71xx–74xx/920001–5, the installation-claim suite 7601/925xxx).
 */
import { beforeAll, describe, expect, test } from "bun:test";
import type { Database } from "@devpad/schema/database/types";
import { github_installation, project, project_release, task, task_issue, user } from "@devpad/schema/database/schema";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { setupIntegration } from "../shared/base-integration-test";
import { with_test_db } from "../shared/test-db";
import { TEST_BASE_URL, TEST_USER_ID } from "./setup";

const WEBHOOK_SECRET = process.env.GITHUB_APP_WEBHOOK_SECRET ?? "dev-github-webhook-secret";

setupIntegration();

const outcome_schema = z.object({
	status: z.string(),
	reason: z.string().optional(),
	detail: z.string().optional(),
	completed: z.array(z.string()).optional(),
	error: z.string().optional(),
});

async function signBody(body: string): Promise<string> {
	const key = await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(WEBHOOK_SECRET),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
	const hex = Array.from(new Uint8Array(signature), (b) => b.toString(16).padStart(2, "0")).join("");
	return `sha256=${hex}`;
}

async function postWebhook(body: string, event_type: string, delivery_guid?: string): Promise<Response> {
	const headers: Record<string, string> = {
		"content-type": "application/json",
		"x-hub-signature-256": await signBody(body),
		"x-github-delivery": delivery_guid ?? crypto.randomUUID(),
		"x-github-event": event_type,
	};
	return fetch(`${TEST_BASE_URL}/github/webhook`, { method: "POST", headers, body });
}

const post = async (event_type: string, payload: unknown, delivery_guid?: string) => {
	const body = JSON.stringify(payload);
	const response = await postWebhook(body, event_type, delivery_guid);
	const json = outcome_schema.parse(await response.json());
	return { response, json };
};

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

const USER_B = "user_inbox_release_b";

const INSTALLATION_A = 926001;
const INSTALLATION_B = 926002;
const REPO_A = 7701;
const REPO_B = 7702;
const REPO_SHARED = 7703;
const REPO_FULL_A = "inbox-a/released";
const REPO_FULL_B = "inbox-b/released";
const REPO_FULL_SHARED = "inbox-shared/shipped";

const T_OPEN = "2026-12-15T10:00:00Z";
const T_CLOSE = "2026-12-15T11:00:00Z";
const T_LATE = "2026-12-15T12:00:00Z"; // after the close
const T_EARLY = "2026-12-15T09:00:00Z"; // before the close

const repo_ref = (id: number, full_name: string) => ({
	id,
	name: full_name.split("/")[1] ?? "released",
	full_name,
});

const issue_event = (
	action: "opened" | "closed",
	installation_id: number,
	repo: { id: number; full_name: string },
	number: number,
	updated_at: string,
) => ({
	action,
	installation: { id: installation_id },
	repository: repo_ref(repo.id, repo.full_name),
	issue: {
		id: repo.id * 1000 + number,
		number,
		node_id: `I_${String(repo.id)}_${String(number)}`,
		title: `Released issue #${String(number)}`,
		body: "shipped upstream",
		state: action === "opened" ? "open" : "closed",
		state_reason: action === "opened" ? null : "completed",
		labels: [{ name: "bug" }],
		user: { login: "octocat" },
		author_association: "CONTRIBUTOR",
		comments: 0,
		html_url: `https://github.com/${repo.full_name}/issues/${String(number)}`,
		updated_at,
		closed_at: action === "opened" ? null : updated_at,
	},
});

const release_event = (
	installation_id: number,
	repo: { id: number; full_name: string },
	fields: { tag: string; published_at: string; prerelease?: boolean; draft?: boolean },
) => ({
	action: "published",
	installation: { id: installation_id },
	repository: repo_ref(repo.id, repo.full_name),
	release: {
		tag_name: fields.tag,
		name: `Release ${fields.tag}`,
		published_at: fields.published_at,
		prerelease: fields.prerelease ?? false,
		...(fields.draft !== undefined ? { draft: fields.draft } : {}),
		target_commitish: "main",
	},
});

/** Mirrors issue `number` on `repo` through the real webhook, flips its mirror to `released` mode, then closes it. */
const seed_released_mirror = async (
	installation_id: number,
	repo: { id: number; full_name: string },
	number: number,
): Promise<string> => {
	const opened = await post("issues", issue_event("opened", installation_id, repo, number, T_OPEN));
	expect(opened.json.status).toBe("applied");
	const task_id = await with_test_db(async (db) => mirror_task_id_of(db, repo.id, number));
	await with_test_db(async (db) => {
		await db.update(task_issue).set({ complete_on: "released" }).where(eq(task_issue.task_id, task_id));
	});
	const closed = await post("issues", issue_event("closed", installation_id, repo, number, T_CLOSE));
	expect(closed.json.status).toBe("applied");
	const mirrored = await with_test_db(async (db) => (await task_row(db, task_id)).progress);
	expect(mirrored).toBe("UNSTARTED");
	return task_id;
};

const mirror_task_id_of = async (db: Database, repo_id: number, number: number): Promise<string> => {
	const rows = await db
		.select()
		.from(task_issue)
		.where(and(eq(task_issue.repo_id, repo_id), eq(task_issue.number, number)));
	expect(rows.length).toBe(1);
	return rows[0].task_id;
};

const task_row = async (db: Database, task_id: string) => {
	const rows = await db.select().from(task).where(eq(task.id, task_id));
	expect(rows.length).toBe(1);
	return rows[0];
};

const releases_of = async (db: Database, repo_id: number) =>
	db.select().from(project_release).where(eq(project_release.repo_id, repo_id));

describe("devpad-inbox release events (task 2.4, AD-13)", () => {
	beforeAll(async () => {
		await with_test_db(async (db) => {
			await db
				.insert(user)
				.values({
					id: USER_B,
					name: "tenant-b-release",
					email: "release-tenant-b@test.example",
					email_verified: new Date().toISOString(),
					image_url: "https://example.com/b.png",
					task_view: "list",
				})
				.onConflictDoNothing();

			const installations: Array<[number, string]> = [
				[INSTALLATION_A, TEST_USER_ID],
				[INSTALLATION_B, USER_B],
			];
			for (const [installation_id, user_id] of installations) {
				await db.insert(github_installation).values({
					installation_id,
					user_id,
					account_id: installation_id + 900000,
					account_login: user_id === TEST_USER_ID ? "tenant-a" : "tenant-b-release",
					account_type: "User",
					repository_selection: "all",
					permissions: { issues: "write" },
					claimed_at: new Date().toISOString(),
				});
			}

			const projects: Array<[string, string, number, string]> = [
				["project_inbox_rel_a", TEST_USER_ID, REPO_A, REPO_FULL_A],
				["project_inbox_rel_b", USER_B, REPO_B, REPO_FULL_B],
				["project_inbox_rel_shared_a", TEST_USER_ID, REPO_SHARED, REPO_FULL_SHARED],
				["project_inbox_rel_shared_b", USER_B, REPO_SHARED, REPO_FULL_SHARED],
			];
			for (const [id, owner_id, repo_id, repo_full] of projects) {
				await db.insert(project).values({
					id,
					owner_id,
					project_id: id,
					name: id,
					status: "DEVELOPMENT",
					visibility: "PRIVATE",
					repo_id,
					repo_url: `https://github.com/${repo_full}`,
					github_autoclose: false,
				});
			}
		});
	});

	test("a released-mode issue that's closed completes on the next release", async () => {
		const task_id = await seed_released_mirror(INSTALLATION_A, { id: REPO_A, full_name: REPO_FULL_A }, 1);

		const released = await post(
			"release",
			release_event(INSTALLATION_A, { id: REPO_A, full_name: REPO_FULL_A }, { tag: "v1.0.0", published_at: T_LATE }),
		);
		expect(released.response.status).toBe(200);
		expect(released.json.status).toBe("completed");
		expect(released.json.completed).toEqual([task_id]);

		await with_test_db(async (db) => {
			const row = await task_row(db, task_id);
			expect(row.progress).toBe("COMPLETED");
			expect(row.completed_via).toBe("github");
			const releases = await releases_of(db, REPO_A);
			expect(releases).toHaveLength(1);
			expect(releases[0].tag).toBe("v1.0.0");
			expect(releases[0].prerelease).toBe(false);
			expect(releases[0].project_id).toBe("project_inbox_rel_a");
			expect(releases[0].installation_id).toBe(INSTALLATION_A);
			expect(releases[0].published_at).toBe(T_LATE);
		});
	});

	test("a prerelease is recorded but completes nothing", async () => {
		const task_id = await seed_released_mirror(INSTALLATION_A, { id: REPO_A, full_name: REPO_FULL_A }, 2);

		const released = await post(
			"release",
			release_event(
				INSTALLATION_A,
				{ id: REPO_A, full_name: REPO_FULL_A },
				{
					tag: "v2.0.0-rc.1",
					published_at: T_LATE,
					prerelease: true,
				},
			),
		);
		expect(released.response.status).toBe(200);
		expect(released.json.status).toBe("applied");
		expect(released.json.detail).toBe("release.published.prerelease");

		await with_test_db(async (db) => {
			expect((await task_row(db, task_id)).progress).toBe("UNSTARTED");
			const releases = await releases_of(db, REPO_A);
			expect(releases).toHaveLength(2);
			const prerelease = releases.find((r) => r.tag === "v2.0.0-rc.1");
			expect(prerelease?.prerelease).toBe(true);
		});
	});

	test("a duplicate delivery is idempotent", async () => {
		const task_id = await seed_released_mirror(INSTALLATION_A, { id: REPO_A, full_name: REPO_FULL_A }, 3);

		const delivery_guid = crypto.randomUUID();
		const payload = release_event(
			INSTALLATION_A,
			{ id: REPO_A, full_name: REPO_FULL_A },
			{
				tag: "v3.0.0",
				published_at: T_LATE,
			},
		);
		const first = await post("release", payload, delivery_guid);
		// a released-mode mirror closed BEFORE this release (the prerelease
		// test's, still waiting) is swept by the next FULL release too — the
		// sweep completes every due mirror in the project, and this test's
		// mirror is among them.
		expect(first.json.completed).toContain(task_id);

		// same GUID + same body → webhook receipt dedupes it
		const redelivered = await post("release", payload, delivery_guid);
		expect(redelivered.json.status).toBe("duplicate");

		// a redelivery GitHub assigns a NEW GUID to (same body) re-runs the
		// sweep: the release row is a no-op and the completed task matches no
		// candidate — a deterministic outcome, never a second completion.
		const replayed = await post("release", payload);
		expect(replayed.json.status).toBe("applied");
		expect(replayed.json.detail).toBe("release.published");

		await with_test_db(async (db) => {
			const releases = await releases_of(db, REPO_A);
			expect(releases.filter((r) => r.tag === "v3.0.0")).toHaveLength(1);
			const row = await task_row(db, task_id);
			expect(row.progress).toBe("COMPLETED");
			expect(row.completed_via).toBe("github");
		});
	});

	test("a release published before the close doesn't complete the task", async () => {
		const task_id = await seed_released_mirror(INSTALLATION_A, { id: REPO_A, full_name: REPO_FULL_A }, 4);

		const released = await post(
			"release",
			release_event(
				INSTALLATION_A,
				{ id: REPO_A, full_name: REPO_FULL_A },
				{
					tag: "v4.0.0",
					published_at: T_EARLY,
				},
			),
		);
		expect(released.response.status).toBe(200);
		expect(released.json.status).toBe("applied");

		await with_test_db(async (db) => {
			expect((await task_row(db, task_id)).progress).toBe("UNSTARTED");
			const releases = await releases_of(db, REPO_A);
			expect(releases.find((r) => r.tag === "v4.0.0")).toBeDefined();
		});

		// the NEXT release (after the close) completes it — close time wins
		const later = await post(
			"release",
			release_event(
				INSTALLATION_A,
				{ id: REPO_A, full_name: REPO_FULL_A },
				{
					tag: "v4.1.0",
					published_at: T_LATE,
				},
			),
		);
		expect(later.json.status).toBe("completed");
		expect(later.json.completed).toContain(task_id);
	});

	test("tenant B's release never completes tenant A's tasks", async () => {
		// both tenants' projects map the SAME GitHub repo; only tenant A has mirrors
		const task_id = await seed_released_mirror(INSTALLATION_A, { id: REPO_SHARED, full_name: REPO_FULL_SHARED }, 1);

		const tenant_b = await post(
			"release",
			release_event(
				INSTALLATION_B,
				{ id: REPO_SHARED, full_name: REPO_FULL_SHARED },
				{
					tag: "v9.9.9",
					published_at: T_LATE,
				},
			),
		);
		expect(tenant_b.response.status).toBe(200);
		expect(tenant_b.json.status).toBe("applied");
		expect(tenant_b.json.completed).toBeUndefined();

		await with_test_db(async (db) => {
			expect((await task_row(db, task_id)).progress).toBe("UNSTARTED");
		});

		// tenant A's own release of the same repo completes its mirror
		const tenant_a = await post(
			"release",
			release_event(
				INSTALLATION_A,
				{ id: REPO_SHARED, full_name: REPO_FULL_SHARED },
				{
					tag: "v1.0.0",
					published_at: T_LATE,
				},
			),
		);
		expect(tenant_a.json.status).toBe("completed");
		expect(tenant_a.json.completed).toContain(task_id);
	});

	test("a closed-mode task is unaffected by releases", async () => {
		const opened = await post(
			"issues",
			issue_event("opened", INSTALLATION_B, { id: REPO_B, full_name: REPO_FULL_B }, 1, T_OPEN),
		);
		expect(opened.json.status).toBe("applied");
		const task_id = await with_test_db(async (db) => mirror_task_id_of(db, REPO_B, 1));

		const released = await post(
			"release",
			release_event(
				INSTALLATION_B,
				{ id: REPO_B, full_name: REPO_FULL_B },
				{
					tag: "v6.0.0",
					published_at: T_LATE,
				},
			),
		);
		expect(released.response.status).toBe(200);
		expect(released.json.status).toBe("applied");

		await with_test_db(async (db) => {
			expect((await task_row(db, task_id)).progress).toBe("UNSTARTED");
		});

		// closed mode completes at the close, not the release
		const closed = await post(
			"issues",
			issue_event("closed", INSTALLATION_B, { id: REPO_B, full_name: REPO_FULL_B }, 1, T_CLOSE),
		);
		expect(closed.json.status).toBe("applied");

		await with_test_db(async (db) => {
			const row = await task_row(db, task_id);
			expect(row.progress).toBe("COMPLETED");
			expect(row.completed_via).toBe("github");
		});

		const after = await post(
			"release",
			release_event(
				INSTALLATION_B,
				{ id: REPO_B, full_name: REPO_FULL_B },
				{
					tag: "v6.1.0",
					published_at: T_LATE,
				},
			),
		);
		expect(after.json.status).toBe("applied");
		expect(after.json.completed).toBeUndefined();
	});
});
