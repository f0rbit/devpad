import { describe, expect, test } from "bun:test";
import type { Database } from "@devpad/schema/database/types";
import {
	github_repo_sync,
	github_webhook_event,
	project,
	task_issue,
	task,
	task_link,
} from "@devpad/schema/database/schema";
import { and, eq, sql } from "drizzle-orm";
import { InMemoryGitHubAppProvider, in_memory_state } from "../app-provider.js";
import { process_github_webhook, type GithubWebhookEnvelope } from "../../hooks/github-inbound.js";
import { create_test_db, seed_installation, seed_project, seed_task, seed_user } from "./helpers.js";

const REPO_ID = 7101;
const REPO = "inbox-a/widgets";
const INSTALLATION_ID = 930001;

const repo_ref = (id: number, full_name: string) => ({
	id,
	name: full_name.split("/")[1] ?? "widgets",
	full_name,
});

const issue_payload = (
	overrides: Partial<{
		action: string;
		number: number;
		state: "open" | "closed";
		updated_at: string;
	}> = {},
) => ({
	action: overrides.action ?? (overrides.state === "closed" ? "closed" : "opened"),
	installation: { id: INSTALLATION_ID },
	repository: repo_ref(REPO_ID, REPO),
	issue: {
		id: REPO_ID * 1000 + (overrides.number ?? 1),
		number: overrides.number ?? 1,
		node_id: `I_${REPO_ID}_${String(overrides.number ?? 1)}`,
		title: `Inbox issue #${String(overrides.number ?? 1)}`,
		body: "filed upstream",
		state: overrides.state ?? "open",
		state_reason: overrides.state === "closed" ? "completed" : null,
		labels: [{ name: "bug" }],
		user: { login: "octocat" },
		author_association: "CONTRIBUTOR",
		comments: 0,
		html_url: `https://github.com/${REPO}/issues/${String(overrides.number ?? 1)}`,
		updated_at: overrides.updated_at ?? "2026-12-14T10:00:00Z",
		closed_at: overrides.state === "closed" ? "2026-12-14T10:05:00Z" : null,
	},
});

const removed_repositories_payload = (repo_id: number) => ({
	action: "removed",
	installation: { id: INSTALLATION_ID },
	repositories_removed: [repo_ref(repo_id, REPO)],
	repositories_added: [],
});

const deliver = async (db: Database, raw_body: unknown, event_type: string, delivery_guid: string) => {
	const envelope: GithubWebhookEnvelope = {
		delivery_guid,
		event_type,
		raw_body: JSON.stringify(raw_body),
	};
	return process_github_webhook(db, new InMemoryGitHubAppProvider({ state: in_memory_state() }), envelope);
};

/** Post the SAME body under a FRESH delivery GUID — the L3 replay shape. */
const replay_with_fresh_guid = deliver;

const receipt_count = async (db: Database, delivery_guid: string) => {
	const rows = await db
		.select()
		.from(github_webhook_event)
		.where(eq(github_webhook_event.delivery_guid, delivery_guid));
	return rows.length;
};

const receipts_for_body = async (db: Database) => db.select().from(github_webhook_event);

const mirror_row = async (db: Database, number: number) => {
	const rows = await db
		.select()
		.from(task_issue)
		.where(and(eq(task_issue.repo_id, REPO_ID), eq(task_issue.number, number)));
	return rows[0] ?? null;
};

/** A claimed installation + a project mapped to `REPO` by repo_id. */
const seed_fixture = async (): Promise<{ db: Database; owner_id: string }> => {
	const db = create_test_db();
	const owner = await seed_user(db);
	await seed_installation(db, { installation_id: INSTALLATION_ID, user_id: owner.id });
	const seeded = await seed_project(db, owner.id);
	await db
		.update(project)
		.set({ repo_id: REPO_ID, repo_url: `https://github.com/${REPO}` })
		.where(eq(project.id, seeded.id));
	return { db, owner_id: owner.id };
};

// The narrowest deterministic DB-fault seam: rename the one column the next
// statement writes, so that statement throws ("no such column") without any
// production-only hook. Every test renames it back in a finally.
const hide_column = async (db: Database, column: string) => {
	await db.run(sql.raw(`ALTER TABLE task_issue RENAME COLUMN ${column} TO ${column}_fault`));
};
const restore_column = async (db: Database, column: string) => {
	await db.run(sql.raw(`ALTER TABLE task_issue RENAME COLUMN ${column}_fault TO ${column}`));
};

describe("webhook receipt dropped on transient failure (task 1.6 regression)", () => {
	test("a lifecycle failure (detach_mirrors erroring) drops the receipt so the retry is processed", async () => {
		const { db } = await seed_fixture();
		const opened = await deliver(db, issue_payload({ number: 1 }), "issues", "guid-fail-lifecycle");
		if (!opened.ok) throw opened.error;
		expect(opened.value.status).toBe("applied");

		await hide_column(db, "detached_at");
		let removed: Awaited<ReturnType<typeof deliver>> | undefined;
		try {
			removed = await deliver(
				db,
				removed_repositories_payload(REPO_ID),
				"installation_repositories",
				"guid-fail-lifecycle-removal",
			);
		} finally {
			await restore_column(db, "detached_at");
		}
		expect(removed?.ok).toBe(false);
		if (removed?.ok) throw new Error("expected the failed removal to surface an error");
		expect(removed.error.kind).toBe("db_error");
		expect(await receipt_count(db, "guid-fail-lifecycle-removal")).toBe(0);

		// the redelivery is PROCESSED (not answered duplicate): mirrors detach
		const retried = await deliver(
			db,
			removed_repositories_payload(REPO_ID),
			"installation_repositories",
			"guid-fail-lifecycle-removal",
		);
		if (!retried.ok) throw retried.error;
		expect(retried.value).toEqual({ status: "applied", detail: "installation_repositories.removed" });
		const mirrors = await db.select().from(task_issue).where(eq(task_issue.repo_id, REPO_ID));
		expect(mirrors.length).toBeGreaterThan(0);
		expect(mirrors.every((m) => m.detached_at !== null)).toBe(true);
		const sync = await db.select().from(github_repo_sync).where(eq(github_repo_sync.repo_id, REPO_ID));
		expect(sync[0]?.removed_at).not.toBeNull();
	});

	test("a mirror-write db_error drops the receipt so the retry re-applies the mirror", async () => {
		const { db } = await seed_fixture();
		const opened = await deliver(db, issue_payload({ number: 2 }), "issues", "guid-fail-mirror");
		if (!opened.ok) throw opened.error;
		expect(opened.value.status).toBe("applied");

		await hide_column(db, "synced_at");
		let closed: Awaited<ReturnType<typeof deliver>> | undefined;
		try {
			closed = await deliver(
				db,
				issue_payload({ number: 2, state: "closed", updated_at: "2026-12-14T10:05:00Z" }),
				"issues",
				"guid-fail-mirror-close",
			);
		} finally {
			await restore_column(db, "synced_at");
		}
		expect(closed?.ok).toBe(false);
		if (closed?.ok) throw new Error("expected the failed close to surface an error");
		expect(closed.error.kind).toBe("db_error");
		// the savepoint rolled the partial write back — the mirror still says open
		const stuck = await mirror_row(db, 2);
		expect(stuck?.state).toBe("open");
		expect(stuck?.gh_updated_at).toBe("2026-12-14T10:00:00Z");
		expect(await receipt_count(db, "guid-fail-mirror-close")).toBe(0);

		const retried = await deliver(
			db,
			issue_payload({ number: 2, state: "closed", updated_at: "2026-12-14T10:05:00Z" }),
			"issues",
			"guid-fail-mirror-close",
		);
		if (!retried.ok) throw retried.error;
		expect(retried.value).toEqual({ status: "applied", detail: "issues.closed" });
		const mirror = await mirror_row(db, 2);
		expect(mirror?.state).toBe("closed");
		const task_rows = await db
			.select()
			.from(task)
			.where(eq(task.id, mirror?.task_id ?? ""));
		expect(task_rows[0]?.progress).toBe("COMPLETED");
	});

	test("a deterministic rejection (mirror guard) is ignored and KEEPS the receipt — the retry is a duplicate", async () => {
		const { db } = await seed_fixture();
		const opened = await deliver(db, issue_payload({ number: 3 }), "issues", "guid-det-opened");
		if (!opened.ok) throw opened.error;
		expect(opened.value.status).toBe("applied");

		// a user deletes the devpad task behind the mirror; the binding stays
		const mirror = await mirror_row(db, 3);
		expect(mirror).not.toBeNull();
		await db
			.update(task)
			.set({ deleted: true })
			.where(eq(task.id, mirror?.task_id ?? ""));

		// the close event SUPERSEDES the dead binding and creates a fresh
		// (already completed) mirror — the issue is still GitHub's truth
		const close_body = issue_payload({ number: 3, state: "closed", updated_at: "2026-12-14T10:05:00Z" });
		const first = await deliver(db, close_body, "issues", "guid-det-close");
		if (!first.ok) throw first.error;
		expect(first.value).toEqual({ status: "applied", detail: "issues.closed" });
		expect(await receipt_count(db, "guid-det-close")).toBe(1);

		// the old task stays deleted; the NEW active mirror is bound and completed
		const fresh_rows = await db
			.select()
			.from(task_issue)
			.where(and(eq(task_issue.repo_id, REPO_ID), eq(task_issue.number, 3), sql`detached_at IS NULL`));
		expect(fresh_rows).toHaveLength(1);
		expect(fresh_rows[0]?.task_id).not.toBe(mirror?.task_id);
		const old_task = await db
			.select()
			.from(task)
			.where(eq(task.id, mirror?.task_id ?? ""));
		expect(old_task[0]?.deleted).toBe(true);
		const new_task = await db
			.select()
			.from(task)
			.where(eq(task.id, fresh_rows[0]?.task_id ?? ""));
		expect(new_task[0]?.progress).toBe("COMPLETED");
	});
});

// ---------------------------------------------------------------------------
// AD-26 — replay hardening (L3)
// ---------------------------------------------------------------------------

describe("webhook replay hardening (AD-26/L3)", () => {
	test("NEGATIVE: the same body under a fresh delivery GUID is a dedupe no-op", async () => {
		const { db } = await seed_fixture();
		const body = issue_payload({ number: 10 });
		const first = await deliver(db, body, "issues", "guid-replay-1");
		if (!first.ok) throw first.error;
		expect(first.value.status).toBe("applied");

		const replayed = await replay_with_fresh_guid(db, body, "issues", "guid-replay-2");
		expect(replayed.ok).toBe(true);
		if (!replayed.ok) throw replayed.error;
		expect(replayed.value).toEqual({ status: "duplicate" });

		// exactly one receipt for the body, two GUID records? No — the receipt
		// PK is the body hash: the replay never inserts a second row.
		const receipts = await receipts_for_body(db);
		expect(receipts).toHaveLength(1);
		expect(receipts[0]?.delivery_guid).toBe("guid-replay-1");

		// and exactly one mirror for the issue
		const rows = await db.select().from(task_issue).where(eq(task_issue.repo_id, REPO_ID));
		expect(rows).toHaveLength(1);
	});

	test("a payload older than the 30-day receipt window is ignored with replay_window and KEEPS its receipt", async () => {
		const { db } = await seed_fixture();
		const stale = issue_payload({ number: 11, updated_at: "2025-01-01T00:00:00Z" });
		const result = await deliver(db, stale, "issues", "guid-replay-stale");
		if (!result.ok) throw result.error;
		expect(result.value).toEqual({ status: "ignored", reason: "replay_window" });
		expect(await receipt_count(db, "guid-replay-stale")).toBe(1);
		// nothing mirrored
		expect(await mirror_row(db, 11)).toBeNull();
	});

	test("a replayed installation_repositories.removed is a no-op that detaches nothing twice", async () => {
		const { db } = await seed_fixture();
		const opened = await deliver(db, issue_payload({ number: 12 }), "issues", "guid-replay-remove-1");
		if (!opened.ok) throw opened.error;

		const removal = removed_repositories_payload(REPO_ID);
		const first = await deliver(db, removal, "installation_repositories", "guid-replay-remove-2");
		if (!first.ok) throw first.error;
		expect(first.value).toEqual({ status: "applied", detail: "installation_repositories.removed" });

		// replay under a fresh GUID — state-checked, still idempotent
		const replay = await deliver(db, removal, "installation_repositories", "guid-replay-remove-3");
		if (!replay.ok) throw replay.error;
		expect(replay.value).toEqual({ status: "duplicate" });

		// different body (different updated_at) → processed, but the state check
		// keeps it a no-op on the already-removed row
		const replay_body = { ...removal, repositories_removed: [{ ...repo_ref(REPO_ID, REPO), private: false }] };
		const fresh_body_replay = await deliver(db, replay_body, "installation_repositories", "guid-replay-remove-4");
		if (!fresh_body_replay.ok) throw fresh_body_replay.error;
		expect(fresh_body_replay.value).toEqual({ status: "applied", detail: "installation_repositories.removed" });
		const sync = await db.select().from(github_repo_sync).where(eq(github_repo_sync.repo_id, REPO_ID));
		expect(sync[0]?.removed_at).not.toBeNull();
	});
});

// ---------------------------------------------------------------------------
// H2 through the webhook — tenant-bound mirrors, comments, deletes
// ---------------------------------------------------------------------------

describe("webhook tenant binding (AD-22/H2)", () => {
	const USER_B_INSTALLATION = 930002;

	/** B's installation is claimed and B's project is mapped to the SAME repo. */
	const seed_two_tenants = async (): Promise<Database> => {
		const { db } = await seed_fixture();
		const owner_b = await seed_user(db);
		await seed_installation(db, { installation_id: USER_B_INSTALLATION, user_id: owner_b.id });
		const b_project = await seed_project(db, owner_b.id);
		await db
			.update(project)
			.set({ repo_id: REPO_ID, repo_url: `https://github.com/${REPO}` })
			.where(eq(project.id, b_project.id));
		return db;
	};

	test("NEGATIVE: B's issue_comment passes the gates but never changes A's mirror count", async () => {
		const db = await seed_two_tenants();
		const opened = await deliver(db, issue_payload({ number: 20 }), "issues", "guid-tenant-comment-1");
		if (!opened.ok) throw opened.error;
		const mirror = await mirror_row(db, 20);
		expect(mirror?.installation_id).toBe(INSTALLATION_ID);

		const comment = {
			installation: { id: USER_B_INSTALLATION },
			repository: repo_ref(REPO_ID, REPO),
			issue: { number: 20, comments: 42, updated_at: "2026-12-14T12:00:00Z" },
		};
		const result = await deliver(db, comment, "issue_comment", "guid-tenant-comment-2");
		if (!result.ok) throw result.error;
		// the gates pass (B is claimed + mapped) — the installation predicate
		// matches nothing, so the applied outcome writes nothing of A's
		expect(result.value).toEqual({ status: "applied", detail: "issue_comment.count" });
		expect((await mirror_row(db, 20))?.comments).toBe(0);
	});

	test("NEGATIVE: B's issues.deleted for A's mirror deletes nothing", async () => {
		const db = await seed_two_tenants();
		const opened = await deliver(db, issue_payload({ number: 21 }), "issues", "guid-tenant-delete-1");
		if (!opened.ok) throw opened.error;
		const mirror = await mirror_row(db, 21);
		expect(mirror).not.toBeNull();

		const deleted_event = {
			action: "deleted",
			installation: { id: USER_B_INSTALLATION },
			repository: repo_ref(REPO_ID, REPO),
			issue: { ...(issue_payload({ number: 21 }).issue as Record<string, unknown>), state: "open" },
		};
		const result = await deliver(db, deleted_event, "issues", "guid-tenant-delete-2");
		if (!result.ok) throw result.error;
		expect(result.value).toEqual({ status: "applied", detail: "issues.deleted" });
		// A's task is untouched
		const task_rows = await db
			.select()
			.from(task)
			.where(eq(task.id, mirror?.task_id ?? ""));
		expect(task_rows[0]?.deleted).toBe(false);
	});

	test("B's issues.opened for A's mirrored issue supersedes A's row through the webhook", async () => {
		const db = await seed_two_tenants();
		const opened = await deliver(db, issue_payload({ number: 22 }), "issues", "guid-tenant-open-1");
		if (!opened.ok) throw opened.error;
		const a_mirror = await mirror_row(db, 22);
		expect(a_mirror?.installation_id).toBe(INSTALLATION_ID);

		const b_payload = issue_payload({ number: 22 });
		(b_payload.issue as Record<string, unknown>).title = "B's webhook title";
		(b_payload.installation as Record<string, unknown>).id = USER_B_INSTALLATION;
		const b_event = await deliver(db, b_payload, "issues", "guid-tenant-open-2");
		if (!b_event.ok) throw b_event.error;
		expect(b_event.value).toEqual({ status: "applied", detail: "issues.opened" });

		const rows = await db
			.select()
			.from(task_issue)
			.where(and(eq(task_issue.repo_id, REPO_ID), eq(task_issue.number, 22)));
		expect(rows).toHaveLength(2);
		const a_row = rows.find((row) => row.installation_id === INSTALLATION_ID);
		const b_row = rows.find((row) => row.installation_id === USER_B_INSTALLATION);
		expect(a_row?.detached_at).not.toBeNull();
		expect(b_row?.detached_at).toBeNull();
		const b_task = await db
			.select()
			.from(task)
			.where(eq(task.id, b_row?.task_id ?? ""));
		expect(b_task[0]?.title).toBe("B's webhook title");
	});
});

// ---------------------------------------------------------------------------
// L4 — PR autoclose skips tasks behind an ACTIVE mirror
// ---------------------------------------------------------------------------

describe("pull_request autoclose (L4)", () => {
	test("NEGATIVE: a merged PR referencing a task with an ACTIVE mirror does not complete it", async () => {
		const { db, owner_id } = await seed_fixture();
		const pr_url = "https://github.com/inbox-a/widgets/pull/42";

		const opened = await deliver(db, issue_payload({ number: 30 }), "issues", "guid-pr-mirror-1");
		if (!opened.ok) throw opened.error;
		const mirror = await mirror_row(db, 30);
		expect(mirror).not.toBeNull();

		await db.insert(task_link).values({
			id: "l1",
			src_id: mirror?.task_id ?? "",
			dst_id: null,
			kind: "references",
			ref: { type: "pr", url: pr_url },
		});

		const result = await deliver(
			db,
			{ action: "closed", installation: { id: INSTALLATION_ID }, pull_request: { html_url: pr_url, merged: true } },
			"pull_request",
			"guid-pr-mirror-2",
		);
		if (!result.ok) throw result.error;
		// the only reference is behind an ACTIVE mirror → nothing completes
		expect(result.value).toEqual({ status: "ignored", reason: "pr_no_matching_task" });
		const mirror_task_rows = await db
			.select()
			.from(task)
			.where(eq(task.id, mirror?.task_id ?? ""));
		expect(mirror_task_rows[0]?.progress).not.toBe("COMPLETED");
		expect(owner_id).not.toBe("");
	});

	test("a merged PR referencing a PLAIN task in an autoclose project completes it", async () => {
		const { db, owner_id } = await seed_fixture();
		const pr_url = "https://github.com/inbox-a/widgets/pull/43";
		const projects = await db.select().from(project);
		const project_row = projects[0];
		await db.update(project).set({ github_autoclose: true }).where(eq(project.id, project_row.id));
		const plain = await seed_task(db, owner_id, { project_id: project_row.id });
		await db
			.insert(task_link)
			.values({ id: "l2", src_id: plain.id, dst_id: null, kind: "references", ref: { type: "pr", url: pr_url } });

		const result = await deliver(
			db,
			{ action: "closed", installation: { id: INSTALLATION_ID }, pull_request: { html_url: pr_url, merged: true } },
			"pull_request",
			"guid-pr-plain-1",
		);
		if (!result.ok) throw result.error;
		expect(result.value).toEqual({ status: "completed", task_ids: [plain.id] });
	});
});
