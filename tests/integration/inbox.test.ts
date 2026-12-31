import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { SessionIntrospectionResult } from "@devpad/schema/contracts";
import {
	github_installation,
	github_repo_sync,
	inbox_dismissal,
	project,
	task,
	task_event,
	task_issue,
	task_link,
	todo_updates,
	tracker_result,
	user,
} from "@devpad/schema/database/schema";
import { inbox_digest_wire, inbox_dismissed_wire, inbox_list_wire } from "@devpad/schema/inbox";
import { sql } from "drizzle-orm";
import type { Database } from "@devpad/schema/database/types";
import { dev_session_introspector } from "../../packages/worker/src/lib/session-introspector.js";
import { setupIntegration } from "../shared/base-integration-test";
import { with_test_db } from "../shared/test-db";
import { createUserSessionCookie } from "../shared/test-utils";
import { TEST_BASE_URL, TEST_USER_ID } from "./setup";

/**
 * devpad-inbox (task 3.1, AD-11/AD-16) — the inbox, dismiss and digest
 * endpoints end to end against the shared integration server.
 *
 * Fixture ranges: repos 79xx, installations 928xxx (the mirror suite owns
 * 71xx–74xx/920001–5, installations-claim 7601/925xxx, releases
 * 77xx/926xxx).
 */

setupIntegration();

const RUN_ID = crypto.randomUUID().slice(0, 8);
const uid = (name: string): string => `${name}_${RUN_ID}`;

const USER_B = uid("user_inbox_it_b");

const INSTALLATION_A = 928101;
const INSTALLATION_B = 928102;

const PROJECT_A = uid("project_inbox_it_a");
const PROJECT_A2 = uid("project_inbox_it_a2");
const PROJECT_B = uid("project_inbox_it_b");

const REPO_UNMAPPED = 7910;
const REPO_UNMAPPED_FULL = "inbox-it/unmapped";
const REPO_A = 7901;
const REPO_A_FULL = "inbox-it/one";
const REPO_B = 7903;
const REPO_B_FULL = "inbox-it/two";

const T_RECENT = "2026-12-15T10:00:00Z";

type Auth = Record<string, string>;
const bearer_auth = (token: string): Auth => ({ authorization: `Bearer ${token}` });
const cookie_auth = (cookie: string): Auth => ({ cookie });
const check_auth = (token: string): Auth => ({ authorization: `Session ${token}` });

const is_record = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const json_of = async (res: Response): Promise<Record<string, unknown>> => {
	const raw: unknown = await res.json();
	return is_record(raw) ? raw : {};
};

const get_inbox = async (auth: Auth, cursor?: number): Promise<{ status: number; body: Record<string, unknown> }> => {
	const suffix = cursor === undefined ? "" : `?cursor=${String(cursor)}`;
	const res = await fetch(`${TEST_BASE_URL}/inbox${suffix}`, { headers: { ...auth } });
	return { status: res.status, body: await json_of(res) };
};

const get_digest = async (auth: Auth): Promise<{ status: number; body: Record<string, unknown> }> => {
	const res = await fetch(`${TEST_BASE_URL}/inbox/digest`, { headers: { ...auth } });
	return { status: res.status, body: await json_of(res) };
};

const post_dismiss = async (auth: Auth, key: string): Promise<{ status: number; body: Record<string, unknown> }> => {
	const res = await fetch(`${TEST_BASE_URL}/inbox/dismiss`, {
		method: "POST",
		headers: { "content-type": "application/json", ...auth },
		body: JSON.stringify({ key }),
	});
	return { status: res.status, body: await json_of(res) };
};

const keys_of = (items: unknown): string[] =>
	Array.isArray(items) ? items.map((item) => (is_record(item) && typeof item.key === "string" ? item.key : "")) : [];

/* ─── direct seeds (full control over mirror state) ────────────────── */

let n = 0;

const seed_task = async (
	db: Database,
	seed: {
		owner_id: string;
		project_id?: string | null;
		title?: string;
		kind?: "task" | "human";
		progress?: "UNSTARTED" | "IN_PROGRESS" | "COMPLETED";
		completed_via?: string | null;
		created_at?: string;
		updated_at?: string;
	},
): Promise<string> => {
	n += 1;
	const id = `${uid("task_inbox_it")}_${String(n)}`;
	await db.insert(task).values({
		id,
		owner_id: seed.owner_id,
		project_id: seed.project_id ?? null,
		title: seed.title ?? `Inbox IT task ${String(n)}`,
		progress: seed.progress ?? "UNSTARTED",
		completed_via: seed.completed_via ?? null,
		kind: seed.kind ?? "task",
		visibility: "PRIVATE",
		priority: "MEDIUM",
		parent_id: null,
		rank: "",
		rev: 0,
		claimed_by: null,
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
		kind: "task.created" | "task.completed" | "task.reopened";
		actor: "user" | "api" | "policy" | "github";
		project_id?: string | null;
		occurred_at: string;
	},
): Promise<void> => {
	await db.insert(task_event).values({
		kind: fields.kind,
		subject_id,
		project_id: fields.project_id ?? null,
		actor: fields.actor,
		payload:
			fields.kind === "task.completed"
				? { kind: "task.completed", via: fields.actor }
				: fields.kind === "task.reopened"
					? { kind: "task.reopened", via: fields.actor }
					: { kind: "task.created", title: "seeded" },
		occurred_at: fields.occurred_at,
	});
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
		gh_updated_at: T_RECENT,
		detached_at: null,
		complete_on: fields.complete_on ?? "closed",
		closed_at: fields.state === "closed" ? "2026-12-15T09:00:00Z" : null,
		synced_at: T_RECENT,
	});
};

describe("devpad-inbox inbox/dismiss/digest endpoints (task 3.1)", () => {
	let api_key_a = "";
	let api_key_b = "";
	let scoped_key_a = "";
	let cookie_a = "";
	let cookie_b = "";
	let check_token = "";
	let seeded_devpad = false;

	const unblocked_pair = async (
		owner_id: string,
		project_id: string | null,
	): Promise<{ blocker: string; consumer: string }> =>
		with_test_db(async (db) => {
			const blocker = await seed_task(db, {
				owner_id,
				project_id,
				progress: "COMPLETED",
				completed_via: "user",
			});
			const consumer = await seed_task(db, { owner_id, project_id });
			await db.insert(task_link).values({ src_id: blocker, dst_id: consumer, kind: "blocks" });
			await seed_event(db, blocker, { kind: "task.completed", actor: "user", project_id, occurred_at: T_RECENT });
			return { blocker, consumer };
		});

	// A second live "devpad" row makes the check principal's allowlist
	// AMBIGUOUS (it denies outright), so remove ours — and only ours — so a
	// later suite creating the real one is not poisoned.
	afterAll(async () => {
		if (!seeded_devpad) return;
		await with_test_db(async (db) => {
			await db.delete(project).where(sql`id = 'project_inbox_it_devpad'`);
		});
	});

	beforeAll(async () => {
		await with_test_db(async (db) => {
			await db
				.insert(user)
				.values({
					id: USER_B,
					github_id: 90210,
					name: "inbox-it-b",
					email: `${USER_B}@test.example`,
					email_verified: T_RECENT,
					image_url: "https://example.com/b.png",
					task_view: "list",
				})
				.onConflictDoNothing();

			for (const [installation_id, owner] of [
				[INSTALLATION_A, TEST_USER_ID],
				[INSTALLATION_B, USER_B],
			] as const) {
				await db.insert(github_installation).values({
					installation_id,
					user_id: owner,
					account_id: installation_id + 900000,
					account_login: owner === TEST_USER_ID ? "inbox-it-a" : "inbox-it-b",
					account_type: "User",
					repository_selection: "all",
					permissions: { issues: "write" },
					claimed_at: T_RECENT,
				});
			}

			for (const [id, owner, repo_id, repo_full] of [
				[PROJECT_A, TEST_USER_ID, REPO_A, REPO_A_FULL],
				[PROJECT_B, USER_B, REPO_B, REPO_B_FULL],
			] as const) {
				await db.insert(project).values({
					id,
					owner_id: owner,
					project_id: id,
					name: id,
					status: "DEVELOPMENT",
					visibility: "PRIVATE",
					repo_id,
					repo_url: `https://github.com/${repo_full}`,
					github_autoclose: false,
				});
			}
			// The check principal's dev/test allowlist names ONE project
			// ("devpad"); an isolated run of this file must be able to resolve
			// it, so seed it only when no live row exists yet (the
			// check-principal suite seeds the same row earlier in a full run).
			const devpad_rows = await db
				.select({ id: project.id })
				.from(project)
				.where(sql`project_id = 'devpad' AND deleted = 0 AND visibility != 'DELETED'`);
			if (devpad_rows.length === 0) {
				seeded_devpad = true;
				await db.insert(project).values({
					id: "project_inbox_it_devpad",
					owner_id: TEST_USER_ID,
					project_id: "devpad",
					name: "devpad",
					status: "DEVELOPMENT",
					visibility: "PRIVATE",
					github_autoclose: false,
				});
			}

			await db.insert(project).values({
				id: PROJECT_A2,
				owner_id: TEST_USER_ID,
				project_id: PROJECT_A2,
				name: PROJECT_A2,
				status: "DEVELOPMENT",
				visibility: "PRIVATE",
				repo_id: 7902,
				repo_url: "https://github.com/inbox-it/two-a",
				github_autoclose: false,
			});

			await db.insert(github_repo_sync).values({
				repo_id: REPO_UNMAPPED,
				installation_id: INSTALLATION_A,
				repo: REPO_UNMAPPED_FULL,
				project_id: null,
				open_count: 3,
				created_at: T_RECENT,
			});

			const mint = async (user_id: string, project_id: string | null): Promise<string> => {
				const value = `devpad_inbox_it_${crypto.randomUUID()}`;
				const hash_buffer = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
				const key_hash = Array.from(new Uint8Array(hash_buffer))
					.map((b) => b.toString(16).padStart(2, "0"))
					.join("");
				await db.insert((await import("@devpad/schema/database/schema")).api_keys).values({
					user_id,
					key_hash,
					scope: "devpad",
					...(project_id !== null ? { project_id } : {}),
				});
				return value;
			};
			api_key_a = await mint(TEST_USER_ID, null);
			api_key_b = await mint(USER_B, null);
			scoped_key_a = await mint(TEST_USER_ID, PROJECT_A);
		});

		cookie_a = await createUserSessionCookie();
		cookie_b = await with_test_db(async (db) => {
			const session_id = crypto.randomUUID();
			const expires_at = Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 30;
			await db
				.insert((await import("@devpad/schema/database/schema")).session)
				.values({ id: session_id, userId: USER_B, expiresAt: expires_at, access_token: "test-access-token" });
			return `auth_session=${session_id}`;
		});

		check_token = "inbox-it-check-tok";
		const check_session: SessionIntrospectionResult = {
			active: true,
			sub: "check-inbox-it",
			scope: ["check:read"],
			package_ids: [],
			trust_policy_id: "trust_inbox_it",
			expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
		};
		dev_session_introspector().register(check_token, check_session);
	});

	test("each item kind appears for the owner, with reset on the first (cursor-less) page", async () => {
		const { consumer } = await unblocked_pair(TEST_USER_ID, PROJECT_A);
		const opened = await with_test_db(async (db) => {
			const task_id = await seed_task(db, { owner_id: TEST_USER_ID, project_id: PROJECT_A });
			await seed_mirror(db, {
				task_id,
				installation_id: INSTALLATION_A,
				repo: REPO_A_FULL,
				number: 1,
				state: "open",
				labels: ["devpad:queue"],
			});
			await seed_event(db, task_id, {
				kind: "task.created",
				actor: "github",
				project_id: PROJECT_A,
				occurred_at: T_RECENT,
			});
			return task_id;
		});

		const human = await with_test_db(async (db) => {
			const task_id = await seed_task(db, { owner_id: TEST_USER_ID, kind: "human", title: "confirm the rollout" });
			return task_id;
		});

		const shipped = await with_test_db(async (db) => {
			const task_id = await seed_task(db, {
				owner_id: TEST_USER_ID,
				project_id: PROJECT_A,
				progress: "COMPLETED",
				completed_via: "github",
			});
			await seed_mirror(db, {
				task_id,
				installation_id: INSTALLATION_A,
				repo: REPO_A_FULL,
				number: 2,
				state: "closed",
				complete_on: "released",
			});
			await seed_event(db, task_id, {
				kind: "task.completed",
				actor: "github",
				project_id: PROJECT_A,
				occurred_at: T_RECENT,
			});
			return task_id;
		});

		const { status, body } = await get_inbox(bearer_auth(api_key_a));
		expect(status).toBe(200);

		// The wire schema is the contract — parse it, never hand-inspect only.
		const page = inbox_list_wire.parse(body);
		expect(page.reset).toBe(true);
		expect(typeof page.cursor).toBe("number");

		const keys = keys_of(page.items);
		expect(keys).toContain(`unblocked:${consumer}`);
		expect(keys).toContain(`issue_opened:${opened}`);
		expect(keys).toContain(`needs_you:${human}`);
		expect(keys).toContain(`shipped:${shipped}`);
		expect(keys).toContain(`unmapped_repo:${String(REPO_UNMAPPED)}`);

		const opened_item = page.items.find((item) => item.key === `issue_opened:${opened}`);
		expect(opened_item?.autonomy).toBe("queue"); // the GitHub label resolves (AD-16)
		expect(opened_item?.issue).toEqual({ type: "issue", repo: REPO_A_FULL, number: 1 });
		expect(opened_item?.project?.id).toBe(PROJECT_A);

		const unmapped_item = page.items.find((item) => item.key === `unmapped_repo:${String(REPO_UNMAPPED)}`);
		expect(unmapped_item?.repo).toBe(REPO_UNMAPPED_FULL);
		expect(unmapped_item?.open_count).toBe(3);
		expect(unmapped_item?.project).toBeNull();
		expect(unmapped_item?.task).toBeNull();

		// Deltas from the high-water cursor: the delta-gated kinds quiet down;
		// the state-derived kinds (needs_you, unmapped repos) stay current.
		const delta = await get_inbox(bearer_auth(api_key_a), page.cursor ?? 0);
		const delta_page = inbox_list_wire.parse(delta.body);
		expect(delta_page.reset).toBe(false);
		expect(keys_of(delta_page.items)).toContain(`needs_you:${human}`);
		expect(keys_of(delta_page.items)).toContain(`unmapped_repo:${String(REPO_UNMAPPED)}`);
		expect(keys_of(delta_page.items)).not.toContain(`unblocked:${consumer}`);
		expect(keys_of(delta_page.items)).not.toContain(`issue_opened:${opened}`);
		expect(keys_of(delta_page.items)).not.toContain(`shipped:${shipped}`);
	});

	test("cursor deltas: new events above the cursor surface; old subjects stay quiet", async () => {
		const { consumer } = await unblocked_pair(TEST_USER_ID, PROJECT_A);
		const first = inbox_list_wire.parse((await get_inbox(bearer_auth(api_key_a))).body);
		expect(keys_of(first.items)).toContain(`unblocked:${consumer}`);

		const delta = inbox_list_wire.parse((await get_inbox(bearer_auth(api_key_a), first.cursor ?? 0)).body);
		expect(delta.items.some((item) => item.key === `unblocked:${consumer}`)).toBe(false);

		// A second completed blocker re-arms a new consumer.
		const { consumer: second } = await unblocked_pair(TEST_USER_ID, PROJECT_A);
		const next = inbox_list_wire.parse((await get_inbox(bearer_auth(api_key_a), first.cursor ?? 0)).body);
		expect(keys_of(next.items)).toContain(`unblocked:${second}`);
	});

	test("a cursor below the retained minimum answers with reset: true", async () => {
		const first = inbox_list_wire.parse((await get_inbox(bearer_auth(api_key_a))).body);
		const cursor = first.cursor ?? 0;

		// Seed one event ABOVE the cursor (so the table keeps a minimum),
		// then simulate retention pruning everything at or below it.
		await with_test_db(async (db) => {
			const rows = await db
				.insert(task_event)
				.values({
					kind: "task.updated",
					subject_id: uid("task_inbox_it_noise"),
					actor: "api",
					payload: { kind: "task.updated", fields: ["description"] },
					occurred_at: T_RECENT,
				})
				.returning({ id: task_event.id });
			expect(rows[0].id).toBeGreaterThan(cursor);
			await db.delete(task_event).where(sql`id <= ${cursor}`);
		});
		const second = inbox_list_wire.parse((await get_inbox(bearer_auth(api_key_a), cursor)).body);
		expect(second.reset).toBe(true);
	});

	test("dismissal hides the item, is idempotent, and clears it from the digest", async () => {
		const human = await with_test_db(async (db) => seed_task(db, { owner_id: TEST_USER_ID, kind: "human" }));
		const key = `needs_you:${human}`;

		const first = await post_dismiss(bearer_auth(api_key_a), key);
		expect(first.status).toBe(200);
		expect(inbox_dismissed_wire.parse(first.body)).toEqual({ ok: true, key });

		const page = inbox_list_wire.parse((await get_inbox(bearer_auth(api_key_a))).body);
		expect(keys_of(page.items)).not.toContain(key);

		const again = await post_dismiss(bearer_auth(api_key_a), key);
		expect(again.status).toBe(200);
		expect(inbox_dismissed_wire.parse(again.body)).toEqual({ ok: true, key });

		const digest = inbox_digest_wire.parse((await get_digest(bearer_auth(api_key_a))).body);
		expect(keys_of(digest.needs_you)).not.toContain(key);
	});

	test("two users each see only their own items and dismissals", async () => {
		const human_a = await with_test_db(async (db) => seed_task(db, { owner_id: TEST_USER_ID, kind: "human" }));
		const human_b = await with_test_db(async (db) => seed_task(db, { owner_id: USER_B, kind: "human" }));

		const page_a = inbox_list_wire.parse((await get_inbox(bearer_auth(api_key_a))).body);
		const page_b = inbox_list_wire.parse((await get_inbox(bearer_auth(api_key_b))).body);
		expect(keys_of(page_a.items)).toContain(`needs_you:${human_a}`);
		expect(keys_of(page_a.items)).not.toContain(`needs_you:${human_b}`);
		expect(keys_of(page_b.items)).toContain(`needs_you:${human_b}`);
		expect(keys_of(page_b.items)).not.toContain(`needs_you:${human_a}`);

		await post_dismiss(bearer_auth(api_key_a), `needs_you:${human_a}`);
		const after_a = inbox_list_wire.parse((await get_inbox(bearer_auth(api_key_a))).body);
		const after_b = inbox_list_wire.parse((await get_inbox(bearer_auth(api_key_b))).body);
		expect(keys_of(after_a.items)).not.toContain(`needs_you:${human_a}`);
		expect(keys_of(after_b.items)).toContain(`needs_you:${human_b}`);
	});

	test("a project-scoped key sees only its project's items (null-project items drop out)", async () => {
		const in_scope = await with_test_db(async (db) =>
			seed_task(db, { owner_id: TEST_USER_ID, project_id: PROJECT_A, kind: "human" }),
		);
		const other_project = await with_test_db(async (db) =>
			seed_task(db, { owner_id: TEST_USER_ID, project_id: PROJECT_A2, kind: "human" }),
		);
		const no_project = await with_test_db(async (db) => seed_task(db, { owner_id: TEST_USER_ID, kind: "human" }));

		const page = inbox_list_wire.parse((await get_inbox(bearer_auth(scoped_key_a))).body);
		const keys = keys_of(page.items);
		expect(keys).toContain(`needs_you:${in_scope}`);
		expect(keys).not.toContain(`needs_you:${other_project}`);
		expect(keys).not.toContain(`needs_you:${no_project}`);
		expect(page.items.some((item) => item.kind === "unmapped_repo")).toBe(false);
	});

	test("the digest groups: unblocked, needs-you, merged-but-unreleased, stale at 7 days, unmapped repos", async () => {
		const { consumer } = await unblocked_pair(TEST_USER_ID, PROJECT_A);

		const human = await with_test_db(async (db) => seed_task(db, { owner_id: TEST_USER_ID, kind: "human" }));

		const unreleased = await with_test_db(async (db) => {
			const task_id = await seed_task(db, { owner_id: TEST_USER_ID, project_id: PROJECT_A });
			await seed_mirror(db, {
				task_id,
				installation_id: INSTALLATION_A,
				repo: REPO_A_FULL,
				number: 3,
				state: "closed",
				complete_on: "released",
			});
			return task_id;
		});

		const stale = await with_test_db(async (db) => {
			const task_id = await seed_task(db, {
				owner_id: TEST_USER_ID,
				project_id: PROJECT_A,
				created_at: "2026-12-07 00:00:00",
				updated_at: "2026-12-07 00:00:00",
			});
			await seed_event(db, task_id, {
				kind: "task.created",
				actor: "api",
				project_id: PROJECT_A,
				occurred_at: "2026-12-07 00:00:00",
			});
			return task_id;
		});

		const digest = inbox_digest_wire.parse((await get_digest(bearer_auth(api_key_a))).body);
		expect(keys_of(digest.unblocked)).toContain(`unblocked:${consumer}`);
		expect(keys_of(digest.needs_you)).toContain(`needs_you:${human}`);
		expect(keys_of(digest.unreleased)).toContain(`unreleased:${unreleased}`);
		expect(keys_of(digest.stale)).toContain(`stale:${stale}`);
		expect(keys_of(digest.unmapped_repos)).toContain(`unmapped_repo:${String(REPO_UNMAPPED)}`);

		// A task with a RECENT event is not stale even though it is old.
		const recently_touched = await with_test_db(async (db) => {
			const task_id = await seed_task(db, {
				owner_id: TEST_USER_ID,
				project_id: PROJECT_A,
				created_at: "2026-12-01 00:00:00",
				updated_at: "2026-12-01 00:00:00",
			});
			await seed_event(db, task_id, {
				kind: "task.created",
				actor: "api",
				project_id: PROJECT_A,
				occurred_at: "2026-12-15 00:00:00",
			});
			return task_id;
		});
		expect(keys_of(digest.stale)).not.toContain(`stale:${recently_touched}`);

		// A six-day-old task is not stale yet.
		const six_days_ago = new Date(Date.now() - 6 * 24 * 60 * 60 * 1000).toISOString().slice(0, 19).replace("T", " ");
		const young = await with_test_db(async (db) =>
			seed_task(db, { owner_id: TEST_USER_ID, project_id: PROJECT_A, created_at: six_days_ago }),
		);
		expect(keys_of(digest.stale)).not.toContain(`stale:${young}`);
	});

	test("reviews are sent only with ?include=reviews; without it the body keeps its old shape", async () => {
		const scan_id = await with_test_db(async (db) => {
			const tracked = await db
				.insert(tracker_result)
				.values({ project_id: PROJECT_A, data: [] })
				.returning({ id: tracker_result.id });
			const rows = await db
				.insert(todo_updates)
				.values({ project_id: PROJECT_A, new_id: tracked[0].id, data: [] })
				.returning({ id: todo_updates.id });
			return rows[0].id;
		});
		const key = `review:scan_diff:${String(scan_id)}`;
		const get = async (path: string, token: string): Promise<Record<string, unknown>> =>
			json_of(await fetch(`${TEST_BASE_URL}${path}`, { headers: bearer_auth(token) }));

		const plain = await get("/inbox", api_key_a);
		expect(Object.keys(plain).toSorted()).toEqual(["cursor", "items", "reset"]);
		expect(keys_of(plain.items)).not.toContain(key);
		const plain_digest = await get("/inbox/digest", api_key_a);
		expect(Object.keys(plain_digest).toSorted()).toEqual([
			"needs_you",
			"stale",
			"unblocked",
			"unmapped_repos",
			"unreleased",
		]);

		const page = await get("/inbox?include=reviews", api_key_a);
		expect(inbox_list_wire.safeParse(page).success).toBe(true);
		expect(keys_of(page.reviews)).toContain(key);
		const groups = await get("/inbox/digest?include=reviews", api_key_a);
		expect(inbox_digest_wire.safeParse(groups).success).toBe(true);
		expect(keys_of(groups.reviews)).toContain(key);
		expect(keys_of((await get("/inbox?include=reviews", scoped_key_a)).reviews)).toContain(key);
		expect(keys_of((await get("/inbox?include=reviews", api_key_b)).reviews)).not.toContain(key);

		// a project-scoped key sees neither another project's review nor one with no project, on both endpoints
		for (const path of ["/inbox?include=reviews", "/inbox/digest?include=reviews"]) {
			const reviews = (await get(path, scoped_key_a)).reviews as Array<{ project: { id: string } | null }>;
			expect(reviews.filter((review) => review.project?.id !== PROJECT_A)).toEqual([]);
		}

		await with_test_db(async (db) => {
			await db.delete(todo_updates).where(sql`id = ${scan_id}`);
		});
		expect(keys_of((await get("/inbox?include=reviews", api_key_a)).reviews)).not.toContain(key);
	});

	test("negative auth: unauthenticated is 401 everywhere; the check principal is denied (personal reads)", async () => {
		const anonymous_list = await get_inbox({});
		expect(anonymous_list.status).toBe(401);
		const anonymous_dismiss = await post_dismiss({}, "unblocked:whatever");
		expect(anonymous_dismiss.status).toBe(401);
		const anonymous_digest = await get_digest({});
		expect(anonymous_digest.status).toBe(401);

		// The check principal is read-only AND personal reads are not allowlisted.
		const check_list = await get_inbox(check_auth(check_token));
		expect(check_list.status).toBe(403);
		const check_digest = await get_digest(check_auth(check_token));
		expect(check_digest.status).toBe(403);
		const check_dismiss = await post_dismiss(check_auth(check_token), "unblocked:whatever");
		expect(check_dismiss.status).toBe(403);
		for (const path of ["/inbox?include=reviews", "/inbox/digest?include=reviews"]) {
			const denied = await fetch(`${TEST_BASE_URL}${path}`, { headers: check_auth(check_token) });
			expect(denied.status).toBe(403);
		}

		// A bad cursor is a 400, not a 500.
		const bad_cursor = await get_inbox(bearer_auth(api_key_a), -5);
		expect(bad_cursor.status).toBe(400);
	});

	test("cookie sessions work alongside API keys", async () => {
		const human = await with_test_db(async (db) => seed_task(db, { owner_id: TEST_USER_ID, kind: "human" }));
		const page = inbox_list_wire.parse((await get_inbox(cookie_auth(cookie_a))).body);
		expect(keys_of(page.items)).toContain(`needs_you:${human}`);

		// USER_B's cookie does not see USER_A's items.
		const page_b = inbox_list_wire.parse((await get_inbox(cookie_auth(cookie_b))).body);
		expect(keys_of(page_b.items)).not.toContain(`needs_you:${human}`);
	});

	test("no inbox_dismissal rows leak across users (dismiss is keyed per user)", async () => {
		const human_b = await with_test_db(async (db) => seed_task(db, { owner_id: USER_B, kind: "human" }));
		const key_b = `needs_you:${human_b}`;
		await post_dismiss(bearer_auth(api_key_a), key_b); // A dismisses B's item key
		const page_b = inbox_list_wire.parse((await get_inbox(bearer_auth(api_key_b))).body);
		expect(keys_of(page_b.items)).toContain(key_b);

		// A's dismissal row exists; B's does not.
		await with_test_db(async (db) => {
			const rows = await db
				.select({ user_id: inbox_dismissal.user_id })
				.from(inbox_dismissal)
				.where(sql`item_key = ${key_b}`);
			expect(rows.map((row) => row.user_id)).toEqual([TEST_USER_ID]);
		});
	});

	test("item keys round-trip through the wire contract", async () => {
		const page = inbox_list_wire.parse((await get_inbox(bearer_auth(api_key_a))).body);
		for (const item of page.items) {
			expect(item.key.length).toBeGreaterThan(0);
			expect(item.changed_at).toMatch(/(Z|\d{2}:\d{2}:\d{2})$/);
			expect(["notify", "queue", "auto"]).toContain(item.autonomy);
		}
	});
});
