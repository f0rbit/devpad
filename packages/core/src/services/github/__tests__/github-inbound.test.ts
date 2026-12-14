import { describe, expect, test } from "bun:test";
import type { Database } from "@devpad/schema/database/types";
import { github_repo_sync, github_webhook_event, project, task_issue, task } from "@devpad/schema/database/schema";
import { and, eq, sql } from "drizzle-orm";
import { InMemoryGitHubAppProvider, in_memory_state } from "../app-provider.js";
import { process_github_webhook, type GithubWebhookEnvelope } from "../../hooks/github-inbound.js";
import { create_test_db, seed_installation, seed_project, seed_user } from "./helpers.js";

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

/** Post the SAME envelope twice; the second must be a dedupe no-op when the first kept its receipt. */
const redeliver = async (db: Database, raw_body: unknown, event_type: string, delivery_guid: string) => ({
	first: await deliver(db, raw_body, event_type, delivery_guid),
	second: await deliver(db, raw_body, event_type, delivery_guid),
});

const receipt_count = async (db: Database, delivery_guid: string) => {
	const rows = await db
		.select()
		.from(github_webhook_event)
		.where(eq(github_webhook_event.delivery_guid, delivery_guid));
	return rows.length;
};

const mirror_row = async (db: Database, number: number) => {
	const rows = await db
		.select()
		.from(task_issue)
		.where(and(eq(task_issue.repo_id, REPO_ID), eq(task_issue.number, number)));
	return rows[0] ?? null;
};

/** A claimed installation + a project mapped to `REPO` by repo_id. */
const seed_fixture = async (): Promise<Database> => {
	const db = create_test_db();
	const owner = await seed_user(db);
	await seed_installation(db, { installation_id: INSTALLATION_ID, user_id: owner.id });
	const seeded = await seed_project(db, owner.id);
	await db
		.update(project)
		.set({ repo_id: REPO_ID, repo_url: `https://github.com/${REPO}` })
		.where(eq(project.id, seeded.id));
	return db;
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
		const db = await seed_fixture();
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
		const db = await seed_fixture();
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
		const db = await seed_fixture();
		const opened = await deliver(db, issue_payload({ number: 3 }), "issues", "guid-det-opened");
		if (!opened.ok) throw opened.error;
		expect(opened.value.status).toBe("applied");

		// a user deletes the devpad task behind the mirror; the mirror row stays
		const mirror = await mirror_row(db, 3);
		expect(mirror).not.toBeNull();
		await db
			.update(task)
			.set({ deleted: true })
			.where(eq(task.id, mirror?.task_id ?? ""));

		// a close event for the deleted task can never succeed — a retry cannot
		// change that — so it is a typed ignore with the receipt kept
		const close_body = issue_payload({ number: 3, state: "closed", updated_at: "2026-12-14T10:05:00Z" });
		const { first, second } = await redeliver(db, close_body, "issues", "guid-det-close");
		if (!first.ok) throw first.error;
		expect(first.value).toEqual({ status: "ignored", reason: "mirror_not_found" });
		expect(await receipt_count(db, "guid-det-close")).toBe(1);
		expect(second.value).toEqual({ status: "duplicate" });

		// and the rolled-back close left the mirror row untouched
		const after = await mirror_row(db, 3);
		expect(after?.state).toBe("open");
	});
});
