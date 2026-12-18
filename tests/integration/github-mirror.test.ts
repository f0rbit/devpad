import { beforeAll, describe, expect, test } from "bun:test";
import type { Database } from "@devpad/schema/database/types";
import {
	github_installation,
	github_repo_sync,
	project,
	task,
	task_issue,
	task_link,
	user,
} from "@devpad/schema/database/schema";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import { setupIntegration } from "../shared/base-integration-test";
import { with_test_db } from "../shared/test-db";
import { TEST_BASE_URL, TEST_USER_ID } from "./setup";

// Matches `dev.ts`'s stable dev-only fallback for GITHUB_APP_WEBHOOK_SECRET.
const WEBHOOK_SECRET = process.env.GITHUB_APP_WEBHOOK_SECRET ?? "dev-github-webhook-secret";

// Calling setupIntegration() boots/registers the shared server + TestDb for
// this file; the returned handle is unused (webhook tests speak raw HTTP).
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
	const body = typeof payload === "string" ? payload : JSON.stringify(payload);
	const response = await postWebhook(body, event_type, delivery_guid);
	const json = outcome_schema.parse(await response.json());
	return { response, json };
};

// ---------------------------------------------------------------------------
// fixture seeding (the claim flow is task 1.5's; webhook tests seed rows)
// ---------------------------------------------------------------------------

const USER_B = "user_inbox_tenant_b";

const seed_installation_row = async (db: Database, installation_id: number, user_id: string | null): Promise<void> => {
	await db.insert(github_installation).values({
		installation_id,
		user_id,
		account_id: installation_id + 900000,
		account_login: user_id === null ? "unclaimed-acct" : user_id === TEST_USER_ID ? "tenant-a" : "tenant-b",
		account_type: "User",
		repository_selection: "all",
		permissions: { issues: "write" },
		claimed_at: user_id === null ? null : new Date().toISOString(),
	});
};

const seed_project_row = async (
	db: Database,
	id: string,
	owner_id: string,
	repo_id: number | null,
	repo_full: string | null,
	autoclose: boolean,
): Promise<void> => {
	const values: typeof project.$inferInsert = {
		id,
		owner_id,
		project_id: id,
		name: id,
		status: "DEVELOPMENT",
		visibility: "PRIVATE",
		repo_id,
		repo_url: repo_full === null ? null : `https://github.com/${repo_full}`,
		github_autoclose: autoclose,
	};
	await db.insert(project).values(values);
};

const seed_task_row = async (db: Database, id: string, owner_id: string, project_id: string): Promise<void> => {
	const values: typeof task.$inferInsert = {
		id,
		owner_id,
		project_id,
		title: `task ${id}`,
		progress: "UNSTARTED",
		visibility: "PRIVATE",
		priority: "MEDIUM",
		kind: "task",
	};
	await db.insert(task).values(values);
};

const seed_pr_link = async (db: Database, task_id: string, pr_url: string): Promise<void> => {
	const values: typeof task_link.$inferInsert = {
		id: `link_${task_id}`,
		src_id: task_id,
		dst_id: null,
		kind: "references",
		ref: { type: "pr", url: pr_url },
	};
	await db.insert(task_link).values(values);
};

const repo_ref = (id: number, full_name: string) => ({
	id,
	name: full_name.split("/")[1] ?? "widgets",
	full_name,
});

const issue_opened_payload = (installation_id: number, repo: { id: number; full_name: string }, number: number) => ({
	action: "opened",
	installation: { id: installation_id },
	repository: repo_ref(repo.id, repo.full_name),
	issue: {
		id: repo.id * 1000 + number,
		number,
		node_id: `I_${String(repo.id)}_${String(number)}`,
		title: `Inbox issue #${String(number)}`,
		body: "filed upstream",
		state: "open",
		state_reason: null,
		labels: [{ name: "bug" }],
		user: { login: "octocat" },
		author_association: "CONTRIBUTOR",
		comments: 0,
		html_url: `https://github.com/${repo.full_name}/issues/${String(number)}`,
		updated_at: "2026-12-14T10:00:00Z",
		closed_at: null,
	},
});

const issue_comment_payload = (
	installation_id: number,
	repo: { id: number; full_name: string },
	number: number,
	comments: number,
) => ({
	installation: { id: installation_id },
	repository: repo_ref(repo.id, repo.full_name),
	issue: {
		number,
		comments,
		updated_at: "2026-12-14T10:05:00Z",
	},
});

const merged_pr_payload = (installation_id: number, pr_url: string) => ({
	action: "closed",
	installation: { id: installation_id },
	pull_request: { html_url: pr_url, merged: true },
});

const mirror_of_task = async (db: Database, task_id: string): Promise<typeof task_issue.$inferSelect | null> => {
	const rows = await db.select().from(task_issue).where(eq(task_issue.task_id, task_id));
	return rows.length === 0 ? null : rows[0];
};

const task_of = async (db: Database, task_id: string): Promise<typeof task.$inferSelect | null> => {
	const rows = await db.select().from(task).where(eq(task.id, task_id));
	return rows.length === 0 ? null : rows[0];
};

describe("devpad-inbox webhook dispatch (task 1.6)", () => {
	beforeAll(async () => {
		await with_test_db(async (db) => {
			await db
				.insert(user)
				.values({
					id: USER_B,
					name: "tenant-b",
					email: "inbox-tenant-b@test.example",
					email_verified: new Date().toISOString(),
					image_url: "https://example.com/b.png",
					task_view: "list",
				})
				.onConflictDoNothing();

			// tenant A (TEST_USER_ID) — mapped project + claimed installation
			await seed_project_row(db, "project_inbox_a1", TEST_USER_ID, 7101, "inbox-a/widgets", true);
			await seed_installation_row(db, 920001, TEST_USER_ID);

			// tenant B — mapped project + claimed installation on a DIFFERENT repo
			await seed_project_row(db, "project_inbox_b1", USER_B, 7201, "inbox-b/gadgets", true);
			await seed_installation_row(db, 920002, USER_B);

			// tenant B's SECOND project mapped to the SAME repo A holds (the
			// cross-tenant supersede fixture)
			await seed_project_row(db, "project_inbox_b2", USER_B, 7101, "inbox-a/widgets", false);

			// an unclaimed installation
			await seed_installation_row(db, 920003, null);
		});
	});

	test("each tenant's issues.opened mirrors only into its own project", async () => {
		const a = await post("issues", issue_opened_payload(920001, { id: 7101, full_name: "inbox-a/widgets" }, 1));
		expect(a.response.status).toBe(200);
		expect(a.json).toEqual({ status: "applied", detail: "issues.opened" });

		const b = await post("issues", issue_opened_payload(920002, { id: 7201, full_name: "inbox-b/gadgets" }, 1));
		expect(b.response.status).toBe(200);

		await with_test_db(async (db) => {
			const mirrors = await db.select().from(task_issue).where(eq(task_issue.repo_id, 7101));
			const first = mirrors.find((m) => m.number === 1);
			expect(first).toBeDefined();
			expect(first.installation_id).toBe(920001);
			expect(mirrors.every((m) => m.detached_at === null)).toBe(true);
			const mirrored_tasks = await db
				.select()
				.from(task)
				.where(and(eq(task.created_by, "github"), inArray(task.project_id, ["project_inbox_a1", "project_inbox_b1"])));
			expect(mirrored_tasks.map((r) => r.project_id).toSorted()).toEqual(["project_inbox_a1", "project_inbox_b1"]);
		});
	});

	test("an unclaimed installation's event is ignored with a 202 and a reason", async () => {
		const result = await post("issues", issue_opened_payload(920003, { id: 7301, full_name: "unclaimed/widgets" }, 1));
		expect(result.response.status).toBe(202);
		expect(result.json.status).toBe("ignored");
		expect(result.json.reason).toBe("installation_unclaimed");
	});

	test("an unknown installation's event is ignored with a 202 and a reason", async () => {
		const result = await post("issues", issue_opened_payload(999999, { id: 7302, full_name: "ghost/widgets" }, 1));
		expect(result.response.status).toBe(202);
		expect(result.json.reason).toBe("installation_unknown");
	});

	test("a duplicate delivery (same GUID + body) is a no-op the second time", async () => {
		const delivery_guid = crypto.randomUUID();
		const first = await post(
			"issues",
			issue_opened_payload(920001, { id: 7101, full_name: "inbox-a/widgets" }, 2),
			delivery_guid,
		);
		expect(first.json.status).toBe("applied");
		const second = await post(
			"issues",
			issue_opened_payload(920001, { id: 7101, full_name: "inbox-a/widgets" }, 2),
			delivery_guid,
		);
		expect(second.json.status).toBe("duplicate");
		expect(second.response.status).toBe(200);
	});

	test("a PR merge in tenant A never completes tenant B's task referencing the same PR URL", async () => {
		const pr_url = "https://github.com/inbox-a/widgets/pull/42";
		let task_a_id = "";
		let task_b_id = "";
		await with_test_db(async (db) => {
			await seed_task_row(db, "task_inbox_pr_a", TEST_USER_ID, "project_inbox_a1");
			await seed_pr_link(db, "task_inbox_pr_a", pr_url);
			await seed_task_row(db, "task_inbox_pr_b", USER_B, "project_inbox_b1");
			await seed_pr_link(db, "task_inbox_pr_b", pr_url);
			task_a_id = "task_inbox_pr_a";
			task_b_id = "task_inbox_pr_b";
		});

		// the PR merge arrives on tenant A's installation
		const result = await post("pull_request", merged_pr_payload(920001, pr_url));
		expect(result.response.status).toBe(200);
		expect(result.json.status).toBe("completed");
		expect(result.json.completed).toEqual([task_a_id]);

		await with_test_db(async (db) => {
			expect((await task_of(db, task_a_id))?.progress).toBe("COMPLETED");
			// tenant B's task is untouched even though B's installation is claimed too
			expect((await task_of(db, task_b_id))?.progress).toBe("UNSTARTED");
		});
	});

	test("issue_comment updates the count only", async () => {
		const opened = await post("issues", issue_opened_payload(920001, { id: 7101, full_name: "inbox-a/widgets" }, 5));
		expect(opened.json.status).toBe("applied");

		const task_id = await with_test_db(async (db) => {
			const mirrors = await db
				.select()
				.from(task_issue)
				.where(and(eq(task_issue.repo_id, 7101), eq(task_issue.number, 5)));
			return mirrors[0]?.task_id ?? "";
		});
		expect(task_id).not.toBe("");

		const commented = await post(
			"issue_comment",
			issue_comment_payload(920001, { id: 7101, full_name: "inbox-a/widgets" }, 5, 7),
		);
		expect(commented.response.status).toBe(200);
		expect(commented.json).toEqual({ status: "applied", detail: "issue_comment.count" });

		await with_test_db(async (db) => {
			const mirror = await mirror_of_task(db, task_id);
			expect(mirror?.comments).toBe(7);
			expect(mirror?.gh_updated_at).toBe("2026-12-14T10:05:00Z");
			// count-only: the task's GitHub-owned fields are untouched
			const task_row = await task_of(db, task_id);
			expect(task_row?.title).toBe("Inbox issue #5");
		});
	});

	test("issue_comment on an unmapped repo is ignored", async () => {
		const result = await post(
			"issue_comment",
			issue_comment_payload(920001, { id: 999001, full_name: "inbox-a/unmapped" }, 1, 3),
		);
		expect(result.response.status).toBe(202);
		expect(result.json.reason).toBe("repo_unmapped");
	});

	test("release.published records the release and completes nothing without released-mode mirrors", async () => {
		const result = await post("release", {
			action: "published",
			installation: { id: 920001 },
			repository: repo_ref(7101, "inbox-a/widgets"),
			release: {
				tag_name: "v1.0.0",
				name: "v1.0.0",
				published_at: "2026-12-14T12:00:00Z",
				prerelease: false,
			},
		});
		expect(result.response.status).toBe(200);
		expect(result.json).toEqual({ status: "applied", detail: "release.published" });
	});

	// -- AD-26 (L3): the dedupe key is the body alone -------------------------

	test("the same body under a fresh delivery GUID is deduped (L3)", async () => {
		const body = issue_opened_payload(920001, { id: 7101, full_name: "inbox-a/widgets" }, 30);
		const first = await post("issues", body, "guid-replay-int-1");
		expect(first.json.status).toBe("applied");

		const replayed = await post("issues", body, "guid-replay-int-2");
		expect(replayed.response.status).toBe(200);
		expect(replayed.json).toEqual({ status: "duplicate" });

		await with_test_db(async (db) => {
			const mirrors = await db
				.select()
				.from(task_issue)
				.where(and(eq(task_issue.repo_id, 7101), eq(task_issue.number, 30)));
			expect(mirrors).toHaveLength(1);
		});
	});

	// -- AD-22 (H2): tenant-bound mirrors ------------------------------------

	test("tenant B's issues.edited for A's mirrored issue supersedes: A detaches intact, B gets its own mirror", async () => {
		const opened = await post("issues", issue_opened_payload(920001, { id: 7101, full_name: "inbox-a/widgets" }, 40));
		expect(opened.json.status).toBe("applied");

		await with_test_db(async (db) => {
			const a_mirror = await db
				.select()
				.from(task_issue)
				.where(and(eq(task_issue.repo_id, 7101), eq(task_issue.number, 40)));
			expect(a_mirror).toHaveLength(1);
			expect(a_mirror[0].installation_id).toBe(920001);
		});

		// B's event for the same (repo_id, number) — B's project is mapped to
		// the same repo, so the gates pass and B's write SUPERSEDES A's row
		const b_payload = issue_opened_payload(920002, { id: 7101, full_name: "inbox-a/widgets" }, 40);
		(b_payload.issue as Record<string, unknown>).title = "B's edited title";
		const b_event = await post("issues", b_payload);
		expect(b_event.json.status).toBe("applied");

		await with_test_db(async (db) => {
			const rows = await db
				.select()
				.from(task_issue)
				.where(and(eq(task_issue.repo_id, 7101), eq(task_issue.number, 40)));
			expect(rows).toHaveLength(2);
			// A's row detached with A's title intact and its task alive
			const a_row = rows.find((row) => row.installation_id === 920001);
			expect(a_row?.detached_at).not.toBeNull();
			const a_task = await db
				.select()
				.from(task)
				.where(eq(task.id, a_row?.task_id ?? ""));
			expect(a_task[0]?.deleted).toBe(false);
			expect(a_task[0]?.owner_id).toBe(TEST_USER_ID);
			// B's row is the active one, bound to B's installation
			const b_row = rows.find((row) => row.installation_id === 920002);
			expect(b_row?.detached_at).toBeNull();
			const b_task = await db
				.select()
				.from(task)
				.where(eq(task.id, b_row?.task_id ?? ""));
			expect(b_task[0]?.owner_id).toBe(USER_B);
			expect(b_task[0]?.title).toBe("B's edited title");
		});
	});

	test("tenant B's issues.deleted never deletes A's task; B's issue_comment never changes A's count", async () => {
		// A mirrors issue 41
		const opened = await post("issues", issue_opened_payload(920001, { id: 7101, full_name: "inbox-a/widgets" }, 41));
		expect(opened.json.status).toBe("applied");

		// B's delete event for the same issue number
		const b_delete = issue_opened_payload(920002, { id: 7101, full_name: "inbox-a/widgets" }, 41);
		(b_delete as Record<string, unknown>).action = "deleted";
		const deleted = await post("issues", b_delete);
		expect(deleted.json.status).toBe("applied");

		// B's comment event
		const commented = await post(
			"issue_comment",
			issue_comment_payload(920002, { id: 7101, full_name: "inbox-a/widgets" }, 41, 77),
		);
		expect(commented.json.status).toBe("applied");

		await with_test_db(async (db) => {
			const rows = await db
				.select()
				.from(task_issue)
				.where(and(eq(task_issue.repo_id, 7101), eq(task_issue.number, 41)));
			// A's row (possibly detached by the earlier supersede test's state;
			// both rows exist) — A's task is never deleted, A's count is never 77
			expect(rows.length).toBeGreaterThan(0);
			for (const row of rows) {
				const task_row = await db.select().from(task).where(eq(task.id, row.task_id));
				if (row.installation_id === 920001) {
					expect(task_row[0]?.deleted).toBe(false);
					expect(row.comments).not.toBe(77);
				} else {
					expect(task_row[0]?.owner_id).toBe(USER_B);
				}
			}
		});
	});

	test("a PR merge referencing a task with an ACTIVE mirror does not complete it (L4)", async () => {
		const opened = await post("issues", issue_opened_payload(920001, { id: 7101, full_name: "inbox-a/widgets" }, 42));
		expect(opened.json.status).toBe("applied");

		const pr_url = "https://github.com/inbox-a/widgets/pull/99";
		await with_test_db(async (db) => {
			const mirror = await db
				.select()
				.from(task_issue)
				.where(and(eq(task_issue.repo_id, 7101), eq(task_issue.number, 42)));
			const active = mirror.find((row) => row.installation_id === 920001 && row.detached_at === null);
			if (active === undefined) throw new Error("expected an active mirror for issue 42");
			await db.insert(task_link).values({
				id: `link_pr_${active.task_id}`,
				src_id: active.task_id,
				dst_id: null,
				kind: "references",
				ref: { type: "pr", url: pr_url },
			});
		});

		const result = await post("pull_request", merged_pr_payload(920001, pr_url));
		// ignored outcomes answer 202
		expect(result.response.status).toBe(202);
		// the only reference is behind an active mirror → nothing completes
		expect(result.json).toEqual({ status: "ignored", reason: "pr_no_matching_task" });

		await with_test_db(async (db) => {
			const mirror = await db
				.select()
				.from(task_issue)
				.where(and(eq(task_issue.repo_id, 7101), eq(task_issue.number, 42)));
			for (const row of mirror) {
				const task_row = await db.select().from(task).where(eq(task.id, row.task_id));
				expect(task_row[0]?.progress).not.toBe("COMPLETED");
			}
		});
	});
});

describe("devpad-inbox installation lifecycle through the webhook (AD-10)", () => {
	test("suspend → events ignored; a later repo removal detaches its mirrors", async () => {
		await with_test_db(async (db) => {
			await seed_project_row(db, "project_inbox_a2", TEST_USER_ID, 7401, "inbox-a/lifecycle", true);
			await seed_installation_row(db, 920004, TEST_USER_ID);
		});

		const opened = await post("issues", issue_opened_payload(920004, { id: 7401, full_name: "inbox-a/lifecycle" }, 9));
		expect(opened.json.status).toBe("applied");

		const suspended = await post("installation", {
			action: "suspend",
			installation: { id: 920004, account: { id: 1, login: "tenant-a", type: "User" }, repository_selection: "all" },
		});
		expect(suspended.json.status).toBe("applied");

		const while_suspended = await post(
			"issues",
			issue_opened_payload(920004, { id: 7401, full_name: "inbox-a/lifecycle" }, 10),
		);
		expect(while_suspended.response.status).toBe(202);
		expect(while_suspended.json.reason).toBe("installation_suspended");

		// removing the suspended repo's installation detaches the mirror
		const removed = await post("installation_repositories", {
			action: "removed",
			installation: { id: 920004 },
			repositories_removed: [repo_ref(7401, "inbox-a/lifecycle")],
			repositories_added: [],
		});
		expect(removed.json.status).toBe("applied");

		await with_test_db(async (db) => {
			const sync = await db.select().from(github_repo_sync).where(eq(github_repo_sync.repo_id, 7401));
			expect(sync).toHaveLength(1);
			expect(sync[0].removed_at).not.toBeNull();
			const mirrors = await db.select().from(task_issue).where(eq(task_issue.repo_id, 7401));
			expect(mirrors.length).toBeGreaterThan(0);
			expect(mirrors.every((m) => m.detached_at !== null)).toBe(true);
		});
	});

	test("installation.deleted detaches every mirror of the installation", async () => {
		await with_test_db(async (db) => {
			await seed_project_row(db, "project_inbox_a3", TEST_USER_ID, 7501, "inbox-a/uninstall", true);
			await seed_installation_row(db, 920005, TEST_USER_ID);
		});

		const opened = await post("issues", issue_opened_payload(920005, { id: 7501, full_name: "inbox-a/uninstall" }, 3));
		expect(opened.json.status).toBe("applied");

		const deleted = await post("installation", {
			action: "deleted",
			installation: { id: 920005, account: { id: 1, login: "tenant-a", type: "User" }, repository_selection: "all" },
		});
		expect(deleted.json.status).toBe("applied");
		expect(deleted.json.detail).toBe("installation.deleted");

		await with_test_db(async (db) => {
			const mirrors = await db
				.select()
				.from(task_issue)
				.where(and(eq(task_issue.installation_id, 920005), isNull(task_issue.detached_at)));
			expect(mirrors).toHaveLength(0);
			// the task itself stays (nothing is deleted — mirrors just unlock)
			const rows = await db.select().from(task).where(eq(task.created_by, "github"));
			expect(rows.length).toBeGreaterThan(0);
		});
	});
});
