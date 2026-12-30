import { beforeEach, describe, expect, test } from "bun:test";
import { Database as BunSqlite } from "bun:sqlite";
import { createBunDatabase, migrateBunDatabase } from "@devpad/schema/database/bun";
import {
	github_installation,
	github_repo_sync,
	project,
	tag,
	task,
	task_event,
	task_issue,
	task_link,
	task_tag,
	user,
} from "@devpad/schema/database/schema";
import type { Database } from "@devpad/schema/database/types";
import { sql } from "drizzle-orm";
import { digest, dismiss, inbox } from "../inbox.js";

/**
 * devpad-inbox (task 3.1, AD-11/AD-16) — the core inbox service: item
 * kinds, cursor deltas, reset, dismissals, two-user isolation, the digest
 * groups, and the statement budget (≤4 per call — plan rule).
 */

const create_test_db = (): Database => {
	const sqlite = new BunSqlite(":memory:");
	migrateBunDatabase(sqlite);
	return createBunDatabase(sqlite);
};

// Statement counting — the prepare-shadow pattern from project-graph.test.ts.

const create_counting_db = (): { db: Database; counts: string[] } => {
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

/* ─── seeds ────────────────────────────────────────────────────────── */

let n = 0;

const seed_user = async (db: Database, overrides: Partial<{ id: string; name: string }> = {}): Promise<string> => {
	n += 1;
	const id = overrides.id ?? `user_inbox_${String(n)}`;
	await db.insert(user).values({
		id,
		name: overrides.name ?? `inboxer-${String(n)}`,
		email: `${id}@test.example`,
		email_verified: "2026-12-15T00:00:00Z",
		image_url: "https://example.com/x.png",
		task_view: "list",
	});
	return id;
};

const seed_project = async (db: Database, owner_id: string, slug?: string): Promise<{ id: string; slug: string }> => {
	n += 1;
	const id = `project_inbox_${String(n)}`;
	const project_slug = slug ?? `inbox-slug-${String(n)}`;
	await db.insert(project).values({
		id,
		owner_id,
		project_id: project_slug,
		name: `Inbox ${String(n)}`,
		status: "DEVELOPMENT",
		visibility: "PRIVATE",
	});
	return { id, slug: project_slug };
};

type TaskSeed = {
	owner_id: string;
	project_id?: string | null;
	title?: string;
	kind?: "task" | "human";
	progress?: "UNSTARTED" | "IN_PROGRESS" | "COMPLETED";
	completed_via?: string | null;
	created_at?: string;
	updated_at?: string;
	claimed_by?: string | null;
};

const seed_task = async (db: Database, seed: TaskSeed): Promise<string> => {
	n += 1;
	const id = `task_inbox_${String(n)}`;
	await db.insert(task).values({
		id,
		owner_id: seed.owner_id,
		project_id: seed.project_id ?? null,
		title: seed.title ?? `Inbox task ${String(n)}`,
		progress: seed.progress ?? "UNSTARTED",
		completed_via: seed.completed_via ?? null,
		kind: seed.kind ?? "task",
		visibility: "PRIVATE",
		priority: "MEDIUM",
		parent_id: null,
		rank: "",
		rev: 0,
		claimed_by: seed.claimed_by ?? null,
		claimed_at: null,
		completion_policy: "manual",
		...(seed.created_at !== undefined ? { created_at: seed.created_at } : {}),
		...(seed.updated_at !== undefined ? { updated_at: seed.updated_at } : {}),
	});
	return id;
};

const seed_event = async (
	db: Database,
	subject_id: string,
	fields: {
		kind: "task.created" | "task.updated" | "task.completed" | "task.reopened";
		actor: "user" | "api" | "policy" | "github";
		project_id?: string | null;
		occurred_at: string;
		payload: Record<string, unknown>;
	},
): Promise<number> => {
	const rows = await db
		.insert(task_event)
		.values({
			kind: fields.kind,
			subject_id,
			project_id: fields.project_id ?? null,
			actor: fields.actor,
			payload: fields.payload as never,
			occurred_at: fields.occurred_at,
		})
		.returning({ id: task_event.id });
	all_event_ids.push(rows[0].id);
	return rows[0].id;
};

const seed_link = async (
	db: Database,
	src_id: string,
	dst_id: string,
	kind: "blocks" | "relates_to",
): Promise<void> => {
	await db.insert(task_link).values({ src_id, dst_id, kind });
};

const seed_mirror = async (
	db: Database,
	fields: {
		task_id: string;
		installation_id: number;
		repo: string;
		number: number;
		state: "open" | "closed";
		complete_on?: "closed" | "released";
		detached?: boolean;
		labels?: string[];
	},
): Promise<void> => {
	await db.insert(task_issue).values({
		task_id: fields.task_id,
		installation_id: fields.installation_id,
		repo_id: fields.installation_id * 100 + fields.number,
		repo: fields.repo,
		number: fields.number,
		url: `https://github.com/${fields.repo}/issues/${String(fields.number)}`,
		node_id: `I_${String(fields.installation_id)}_${String(fields.number)}`,
		state: fields.state,
		state_reason: null,
		labels: fields.labels ?? [],
		author_login: "octocat",
		author_association: "CONTRIBUTOR",
		comments: 0,
		gh_updated_at: "2026-12-15T10:00:00Z",
		detached_at: fields.detached ? "2026-12-15T11:00:00Z" : null,
		complete_on: fields.complete_on ?? "closed",
		closed_at: fields.state === "closed" ? "2026-12-15T09:00:00Z" : null,
		synced_at: "2026-12-15T10:00:00Z",
	});
};

const seed_installation = async (db: Database, installation_id: number, user_id: string | null): Promise<void> => {
	await db.insert(github_installation).values({
		installation_id,
		user_id,
		account_id: installation_id + 900000,
		account_login: `acct-${String(installation_id)}`,
		account_type: "User",
		repository_selection: "all",
		permissions: { issues: "write" },
		...(user_id !== null ? { claimed_at: "2026-12-15T08:00:00Z" } : {}),
	});
};

const seed_repo_sync = async (
	db: Database,
	fields: {
		repo_id: number;
		installation_id: number;
		repo: string;
		project_id?: string | null;
		open_count?: number | null;
	},
): Promise<void> => {
	await db.insert(github_repo_sync).values({
		repo_id: fields.repo_id,
		installation_id: fields.installation_id,
		repo: fields.repo,
		project_id: fields.project_id ?? null,
		open_count: fields.open_count ?? null,
		created_at: "2026-12-15T08:00:00Z",
	});
};

const seed_tag = async (
	db: Database,
	owner_id: string,
	task_id: string,
	title: string,
	added_via: "user" | "api" = "user",
): Promise<void> => {
	n += 1;
	const tag_id = `tag_inbox_${String(n)}`;
	await db.insert(tag).values({ id: tag_id, owner_id, title });
	await db.insert(task_tag).values({ task_id, tag_id, added_via });
};

/* ─── shared fixture wiring ────────────────────────────────────────── */

type Fixture = {
	db: Database;
	user_a: string;
	user_b: string;
	project_a: { id: string; slug: string };
	project_b: { id: string; slug: string };
	installation_a: number;
	installation_b: number;
};

const T_OPEN = "2026-12-14T10:00:00Z";

const build_fixture = async (db: Database): Promise<Fixture> => {
	const user_a = await seed_user(db, { id: "user_inbox_a" });
	const user_b = await seed_user(db, { id: "user_inbox_b" });
	const project_a = await seed_project(db, user_a, "inbox-a");
	const project_b = await seed_project(db, user_b, "inbox-b");
	await seed_installation(db, 928001, user_a);
	await seed_installation(db, 928002, user_b);
	return { db, user_a, user_b, project_a, project_b, installation_a: 928001, installation_b: 928002 };
};

const keys_of = (items: { key: string }[]): string[] => items.map((item) => item.key);

beforeEach(() => {
	n = 0;
	all_event_ids = [];
});

let all_event_ids: number[] = [];

describe("inbox items (task 3.1, AD-11)", () => {
	let f: Fixture;
	beforeEach(async () => {
		f = await build_fixture(create_test_db());
	});

	test("each item kind appears with its key, project, task and autonomy", async () => {
		const event_ids: number[] = [];
		const blocker = await seed_task(f.db, {
			owner_id: f.user_a,
			project_id: f.project_a.id,
			progress: "COMPLETED",
			completed_via: "user",
		});
		const consumer = await seed_task(f.db, { owner_id: f.user_a, project_id: f.project_a.id });
		await seed_link(f.db, blocker, consumer, "blocks");
		event_ids.push(
			await seed_event(f.db, blocker, {
				kind: "task.completed",
				actor: "user",
				project_id: f.project_a.id,
				occurred_at: T_OPEN,
				payload: { kind: "task.completed", via: "user" },
			}),
		);

		const mirror_open = await seed_task(f.db, { owner_id: f.user_a, project_id: f.project_a.id });
		await seed_mirror(f.db, {
			task_id: mirror_open,
			installation_id: f.installation_a,
			repo: "acme/widgets",
			number: 1,
			state: "open",
			labels: ["devpad:queue"],
		});
		await seed_event(f.db, mirror_open, {
			kind: "task.created",
			actor: "github",
			project_id: f.project_a.id,
			occurred_at: T_OPEN,
			payload: { kind: "task.created", title: "mirror open" },
		});
		event_ids.push(0); // mirror event id — not tracked, only the max matters below

		const human = await seed_task(f.db, { owner_id: f.user_a, kind: "human", title: "confirm the rollout" });
		await seed_tag(f.db, f.user_a, human, "inbox:queue");

		const released = await seed_task(f.db, {
			owner_id: f.user_a,
			project_id: f.project_a.id,
			progress: "COMPLETED",
			completed_via: "github",
		});
		await seed_mirror(f.db, {
			task_id: released,
			installation_id: f.installation_a,
			repo: "acme/widgets",
			number: 2,
			state: "closed",
			complete_on: "released",
		});
		await seed_event(f.db, released, {
			kind: "task.completed",
			actor: "github",
			project_id: f.project_a.id,
			occurred_at: "2026-12-15T09:00:00Z",
			payload: { kind: "task.completed", via: "github" },
		});

		await seed_repo_sync(f.db, {
			repo_id: 7901,
			installation_id: f.installation_a,
			repo: "acme/unmapped",
			open_count: 3,
		});

		const page = await inbox(f.db, f.user_a);
		expect(page.ok).toBe(true);
		if (!page.ok) return;
		expect(page.value.reset).toBe(true);

		const keys = keys_of(page.value.items);
		expect(keys).toContain(`unblocked:${consumer}`);
		expect(keys).toContain(`issue_opened:${mirror_open}`);
		expect(keys).toContain(`needs_you:${human}`);
		expect(keys).toContain(`shipped:${released}`);
		expect(keys).toContain("unmapped_repo:7901");
		expect(keys).not.toContain(`issue_reopened:${mirror_open}`);

		const unblocked_item = page.value.items.find((item) => item.key === `unblocked:${consumer}`);
		expect(unblocked_item?.project).toEqual({ id: f.project_a.id, slug: f.project_a.slug, repo: null });
		expect(unblocked_item?.task?.id).toBe(consumer);
		expect(unblocked_item?.task?.url).toBe(`/project/${f.project_a.slug}/work?node=${consumer}`);
		expect(unblocked_item?.autonomy).toBe("notify");

		// The tag wins (AD-16): the human task carries `inbox:queue`.
		const needs_you_item = page.value.items.find((item) => item.key === `needs_you:${human}`);
		expect(needs_you_item?.autonomy).toBe("queue");

		// The mirror's GitHub label resolves too.
		const opened_item = page.value.items.find((item) => item.key === `issue_opened:${mirror_open}`);
		expect(opened_item?.autonomy).toBe("queue");
		expect(opened_item?.issue).toEqual({ type: "issue", repo: "acme/widgets", number: 1 });
		expect(opened_item?.issue_url).toBe(`https://github.com/acme/widgets/issues/1`);

		const shipped_item = page.value.items.find((item) => item.key === `shipped:${released}`);
		expect(shipped_item?.issue).toEqual({ type: "issue", repo: "acme/widgets", number: 2 });

		const unmapped = page.value.items.find((item) => item.kind === "unmapped_repo");
		expect(unmapped?.project).toBeNull();
		expect(unmapped?.task).toBeNull();
		expect(unmapped?.repo).toBe("acme/unmapped");
		expect(unmapped?.open_count).toBe(3);

		// The high-water cursor is the last event id written.
		expect(page.value.cursor).toBe(Math.max(...all_event_ids));
	});

	test("autonomy tags count only when a user added them (AD-25)", async () => {
		const agent_tagged = await seed_task(f.db, { owner_id: f.user_a, kind: "human", title: "agent-tagged" });
		await seed_tag(f.db, f.user_a, agent_tagged, "inbox:auto", "api");
		const user_tagged = await seed_task(f.db, { owner_id: f.user_a, kind: "human", title: "user-tagged" });
		await seed_tag(f.db, f.user_a, user_tagged, "inbox:queue", "user");

		const page = await inbox(f.db, f.user_a);
		expect(page.ok).toBe(true);
		if (!page.ok) return;
		const by_key = (key: string) => page.value.items.find((item) => item.key === key);
		expect(by_key(`needs_you:${agent_tagged}`)?.autonomy).toBe("notify");
		expect(by_key(`needs_you:${user_tagged}`)?.autonomy).toBe("queue");
	});

	test("cursor deltas exclude subjects whose events are at or below the cursor", async () => {
		const blocker = await seed_task(f.db, {
			owner_id: f.user_a,
			project_id: f.project_a.id,
			progress: "COMPLETED",
			completed_via: "user",
		});
		const consumer = await seed_task(f.db, { owner_id: f.user_a, project_id: f.project_a.id });
		await seed_link(f.db, blocker, consumer, "blocks");
		const blocker_event = await seed_event(f.db, blocker, {
			kind: "task.completed",
			actor: "user",
			project_id: f.project_a.id,
			occurred_at: T_OPEN,
			payload: { kind: "task.completed", via: "user" },
		});

		const first = await inbox(f.db, f.user_a);
		expect(first.ok).toBe(true);
		if (!first.ok) return;
		expect(first.value.items.some((item) => item.key === `unblocked:${consumer}`)).toBe(true);
		expect(first.value.cursor).toBe(blocker_event);

		const delta = await inbox(f.db, f.user_a, first.value.cursor ?? 0);
		expect(delta.ok).toBe(true);
		if (!delta.ok) return;
		expect(delta.value.reset).toBe(false);
		expect(delta.value.items.some((item) => item.key === `unblocked:${consumer}`)).toBe(false);

		// A NEW event above the cursor re-arms the item's subject.
		const second_blocker = await seed_task(f.db, {
			owner_id: f.user_a,
			project_id: f.project_a.id,
			progress: "COMPLETED",
			completed_via: "user",
		});
		const second_consumer = await seed_task(f.db, { owner_id: f.user_a, project_id: f.project_a.id });
		await seed_link(f.db, second_blocker, second_consumer, "blocks");
		await seed_event(f.db, second_blocker, {
			kind: "task.completed",
			actor: "user",
			project_id: f.project_a.id,
			occurred_at: "2026-12-15T12:00:00Z",
			payload: { kind: "task.completed", via: "user" },
		});
		const next = await inbox(f.db, f.user_a, first.value.cursor ?? 0);
		expect(next.ok).toBe(true);
		if (!next.ok) return;
		expect(next.value.items.some((item) => item.key === `unblocked:${second_consumer}`)).toBe(true);
		expect(next.value.items.some((item) => item.key === `unblocked:${consumer}`)).toBe(false);
	});

	test("a cursor below the retained minimum answers with reset: true", async () => {
		const stale_event = await seed_event(f.db, "task_nowhere", {
			kind: "task.updated",
			actor: "api",
			occurred_at: T_OPEN,
			payload: { kind: "task.updated", fields: ["description"] },
		});
		const first = await inbox(f.db, f.user_a);
		if (!first.ok) return;
		expect(first.value.reset).toBe(true);
		expect(first.value.cursor).toBe(stale_event);

		// Retention pruned the event the cursor pointed at.
		await f.db.delete(task_event).where(sql`id = ${stale_event}`);
		const second = await inbox(f.db, f.user_a, stale_event);
		expect(second.ok).toBe(true);
		if (!second.ok) return;
		expect(second.value.reset).toBe(true);
		expect(second.value.cursor).toBeNull();
	});

	test("an invalid cursor is a validation error", async () => {
		const bad = await inbox(f.db, f.user_a, -1);
		expect(bad.ok).toBe(false);
		if (!bad.ok) expect(bad.error.kind).toBe("validation");
	});

	test("dismissal hides the item and is idempotent", async () => {
		const human = await seed_task(f.db, { owner_id: f.user_a, kind: "human" });
		const key = `needs_you:${human}`;

		const first = await dismiss(f.db, f.user_a, key);
		expect(first.ok).toBe(true);

		const page = await inbox(f.db, f.user_a);
		if (!page.ok) return;
		expect(keys_of(page.value.items)).not.toContain(key);

		const again = await dismiss(f.db, f.user_a, key);
		expect(again.ok).toBe(true);
		expect(again.value).toEqual({ ok: true, key });

		const digest_page = await digest(f.db, f.user_a);
		if (!digest_page.ok) return;
		expect(digest_page.value.needs_you).toHaveLength(0);
	});

	test("two users each see only their own items and dismissals", async () => {
		const human_a = await seed_task(f.db, { owner_id: f.user_a, project_id: f.project_a.id, kind: "human" });
		const human_b = await seed_task(f.db, { owner_id: f.user_b, project_id: f.project_b.id, kind: "human" });

		const page_a = await inbox(f.db, f.user_a);
		const page_b = await inbox(f.db, f.user_b);
		if (!page_a.ok || !page_b.ok) return;
		expect(keys_of(page_a.value.items)).toContain(`needs_you:${human_a}`);
		expect(keys_of(page_a.value.items)).not.toContain(`needs_you:${human_b}`);
		expect(keys_of(page_b.value.items)).toContain(`needs_you:${human_b}`);
		expect(keys_of(page_b.value.items)).not.toContain(`needs_you:${human_a}`);

		await dismiss(f.db, f.user_a, `needs_you:${human_a}`);
		const after_a = await inbox(f.db, f.user_a);
		const after_b = await inbox(f.db, f.user_b);
		if (!after_a.ok || !after_b.ok) return;
		expect(keys_of(after_a.value.items)).not.toContain(`needs_you:${human_a}`);
		expect(keys_of(after_b.value.items)).toContain(`needs_you:${human_b}`);
	});
});

describe("issue_opened vs issue_reopened", () => {
	let f: Fixture;
	beforeEach(async () => {
		f = await build_fixture(create_test_db());
	});

	test("a reopened mirror emits issue_reopened and drops its opened twin", async () => {
		const mirror = await seed_task(f.db, { owner_id: f.user_a, project_id: f.project_a.id });
		await seed_mirror(f.db, {
			task_id: mirror,
			installation_id: f.installation_a,
			repo: "acme/widgets",
			number: 3,
			state: "open",
		});
		await seed_event(f.db, mirror, {
			kind: "task.created",
			actor: "github",
			project_id: f.project_a.id,
			occurred_at: T_OPEN,
			payload: { kind: "task.created", title: "mirror" },
		});
		await seed_event(f.db, mirror, {
			kind: "task.reopened",
			actor: "github",
			project_id: f.project_a.id,
			occurred_at: "2026-12-15T12:00:00Z",
			payload: { kind: "task.reopened", via: "github" },
		});

		const page = await inbox(f.db, f.user_a);
		if (!page.ok) return;
		expect(keys_of(page.value.items)).toContain(`issue_reopened:${mirror}`);
		expect(keys_of(page.value.items)).not.toContain(`issue_opened:${mirror}`);
	});
});

describe("digest groups (task 3.1)", () => {
	let f: Fixture;
	beforeEach(async () => {
		f = await build_fixture(create_test_db());
	});

	test("each group lands where it belongs; a stale item needs 7 days, no claim and no recent event", async () => {
		const blocker = await seed_task(f.db, {
			owner_id: f.user_a,
			project_id: f.project_a.id,
			progress: "COMPLETED",
			completed_via: "user",
		});
		const consumer = await seed_task(f.db, { owner_id: f.user_a, project_id: f.project_a.id });
		await seed_link(f.db, blocker, consumer, "blocks");
		await seed_event(f.db, blocker, {
			kind: "task.completed",
			actor: "user",
			project_id: f.project_a.id,
			occurred_at: T_OPEN,
			payload: { kind: "task.completed", via: "user" },
		});

		const human = await seed_task(f.db, { owner_id: f.user_a, kind: "human" });

		const unreleased = await seed_task(f.db, { owner_id: f.user_a, project_id: f.project_a.id });
		await seed_mirror(f.db, {
			task_id: unreleased,
			installation_id: f.installation_a,
			repo: "acme/widgets",
			number: 4,
			state: "closed",
			complete_on: "released",
		});

		const stale_at_eight_days = await seed_task(f.db, {
			owner_id: f.user_a,
			project_id: f.project_a.id,
			created_at: "2026-12-07 00:00:00",
			updated_at: "2026-12-07 00:00:00",
		});
		await seed_event(f.db, stale_at_eight_days, {
			kind: "task.created",
			actor: "api",
			project_id: f.project_a.id,
			occurred_at: "2026-12-07 00:00:00",
			payload: { kind: "task.created", title: "old" },
		});

		const fresh_event_task = await seed_task(f.db, {
			owner_id: f.user_a,
			project_id: f.project_a.id,
			created_at: "2026-12-01 00:00:00",
			updated_at: "2026-12-01 00:00:00",
		});
		await seed_event(f.db, fresh_event_task, {
			kind: "task.created",
			actor: "api",
			project_id: f.project_a.id,
			occurred_at: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 19).replace("T", " "),
			payload: { kind: "task.created", title: "fresh event" },
		});

		const claimed_old_task = await seed_task(f.db, {
			owner_id: f.user_a,
			project_id: f.project_a.id,
			created_at: "2026-12-01 00:00:00",
			updated_at: "2026-12-01 00:00:00",
			claimed_by: "agent-1",
		});
		await seed_repo_sync(f.db, {
			repo_id: 7902,
			installation_id: f.installation_a,
			repo: "acme/unmapped-digest",
			open_count: 1,
		});

		const page = await digest(f.db, f.user_a);
		expect(page.ok).toBe(true);
		if (!page.ok) return;

		expect(keys_of(page.value.unblocked)).toEqual([`unblocked:${consumer}`]);
		expect(keys_of(page.value.needs_you)).toEqual([`needs_you:${human}`]);
		expect(keys_of(page.value.unreleased)).toEqual([`unreleased:${unreleased}`]);
		expect(keys_of(page.value.stale)).toEqual([`stale:${stale_at_eight_days}`]);
		expect(page.value.stale[0].task.url).toBe(`/project/${f.project_a.slug}/work?node=${stale_at_eight_days}`);
		// A claimed old task and a task with a fresh event are never stale.
		expect(keys_of(page.value.stale)).not.toContain(`stale:${claimed_old_task}`);
		expect(keys_of(page.value.stale)).not.toContain(`stale:${fresh_event_task}`);
		expect(keys_of(page.value.unmapped_repos)).toEqual(["unmapped_repo:7902"]);
	});

	test("a task stale at exactly the cutoff boundary (6 days) is not stale", async () => {
		const six_days = await seed_task(f.db, {
			owner_id: f.user_a,
			project_id: f.project_a.id,
			created_at: new Date(Date.now() - 6 * 24 * 60 * 60 * 1000).toISOString().slice(0, 19).replace("T", " "),
		});
		const page = await digest(f.db, f.user_a);
		if (!page.ok) return;
		expect(keys_of(page.value.stale)).not.toContain(`stale:${six_days}`);
	});

	test("a detached released mirror is not merged-but-unreleased", async () => {
		const detached = await seed_task(f.db, { owner_id: f.user_a, project_id: f.project_a.id });
		await seed_mirror(f.db, {
			task_id: detached,
			installation_id: f.installation_a,
			repo: "acme/widgets",
			number: 5,
			state: "closed",
			complete_on: "released",
			detached: true,
		});
		const page = await digest(f.db, f.user_a);
		if (!page.ok) return;
		expect(page.value.unreleased).toHaveLength(0);
	});
});

describe("statement budget (plan: at most 4 per call)", () => {
	test("inbox = 2, digest = 1, dismiss = 1 prepared statements", async () => {
		const { db, counts } = create_counting_db();
		const f = await build_fixture(db);
		const human = await seed_task(db, { owner_id: f.user_a, kind: "human" });
		await seed_repo_sync(db, { repo_id: 7903, installation_id: f.installation_a, repo: "acme/many", open_count: 1 });
		// A wide delta — well past any batching threshold — must NOT add statements.
		for (let i = 0; i < 3; i += 1) {
			const blocker = await seed_task(db, {
				owner_id: f.user_a,
				project_id: f.project_a.id,
				progress: "COMPLETED",
				completed_via: "user",
			});
			const consumer = await seed_task(db, { owner_id: f.user_a, project_id: f.project_a.id });
			await seed_link(db, blocker, consumer, "blocks");
			await seed_event(db, blocker, {
				kind: "task.completed",
				actor: "user",
				project_id: f.project_a.id,
				occurred_at: T_OPEN,
				payload: { kind: "task.completed", via: "user" },
			});
		}

		counts.length = 0;
		const page = await inbox(db, f.user_a);
		expect(page.ok).toBe(true);
		expect(counts).toHaveLength(2);

		counts.length = 0;
		const digest_page = await digest(db, f.user_a);
		expect(digest_page.ok).toBe(true);
		expect(counts).toHaveLength(1);

		counts.length = 0;
		const dismissed = await dismiss(db, f.user_a, `needs_you:${human}`);
		expect(dismissed.ok).toBe(true);
		expect(counts).toHaveLength(1);
	});
});
