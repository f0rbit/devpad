import { describe, expect, test } from "bun:test";
import { github_installation, github_repo_sync, task } from "@devpad/schema/database/schema";
import { eq } from "drizzle-orm";
import type { Database } from "@devpad/schema/database/types";
import { InMemoryGitHubAppProvider, in_memory_state } from "../app-provider.js";
import { apply_installation_event, disconnect, purge_unclaimed, release_claim, resolve } from "../installations.js";
import { upsert_mirror } from "../mirror.js";
import {
	create_test_db,
	make_issue,
	mirror_of,
	seed_installation,
	seed_mapped_project,
	seed_repo_sync,
	seed_user,
	webhook_opts,
} from "./helpers.js";

const installation_payload = (
	id: number,
	overrides: {
		account_type?: string;
		repository_selection?: string;
		permissions?: Record<string, string>;
		repositories?: Array<{ id: number; name: string; full_name: string; private?: boolean }>;
	} = {},
) => ({
	action: "created",
	installation: {
		id,
		account: { id: id + 500000, login: "acme", type: overrides.account_type ?? "User" },
		repository_selection: overrides.repository_selection ?? "all",
		permissions: overrides.permissions ?? { issues: "write", contents: "read" },
		...(overrides.repositories !== undefined ? { repositories: overrides.repositories } : {}),
	},
});

const repositories_payload = (
	installation_id: number,
	action: "added" | "removed",
	repos: Array<{ id: number; name: string; full_name: string; private?: boolean }>,
) => ({
	action,
	installation: { id: installation_id },
	repositories_added: action === "added" ? repos : [],
	repositories_removed: action === "removed" ? repos : [],
});

const repo_ref = (id: number, full_name = "acme/widgets", extra: Record<string, unknown> = {}) => ({
	id,
	name: full_name.split("/")[1] ?? "widgets",
	full_name,
	...extra,
});

const transferred_payload = (installation_id: number, repo_id: number, full_name: string, owner_login: string) => ({
	action: "transferred",
	installation: { id: installation_id },
	repository: { ...repo_ref(repo_id, full_name), owner: { login: owner_login } },
});

describe("installations.resolve", () => {
	test("kind precedence: unknown → unclaimed → suspended → claimed → deleted", async () => {
		const db: Database = create_test_db();
		expect(await resolve(db, 424242)).toEqual({ kind: "unknown" });

		await seed_installation(db, { installation_id: 910050, user_id: null });
		expect((await resolve(db, 910050)).kind).toBe("unclaimed");

		const owner = await seed_user(db);
		await seed_installation(db, {
			installation_id: 910051,
			user_id: owner.id,
			suspended_at: new Date().toISOString(),
		});
		expect((await resolve(db, 910051)).kind).toBe("suspended");

		await db
			.update(github_installation)
			.set({ suspended_at: null })
			.where(eq(github_installation.installation_id, 910051));
		expect((await resolve(db, 910051)).kind).toBe("claimed");

		await db
			.update(github_installation)
			.set({ deleted_at: new Date().toISOString() })
			.where(eq(github_installation.installation_id, 910051));
		const deleted = resolve(db, 910051);
		expect((await deleted).kind).toBe("deleted");
	});
});

describe("apply_installation_event", () => {
	test("created → unclaimed row; unclaimed rows NEVER page the provider (6.3 fairness)", async () => {
		const db = create_test_db();
		const provider = new InMemoryGitHubAppProvider({ state: in_memory_state() });
		provider.state.installations.set(910100, {
			id: 910100,
			account: { id: 600, login: "acme", type: "User" },
			repository_selection: "all",
			permissions: { issues: "write" },
			suspended_at: null,
		});
		provider.state.repos.set(910100, [
			{ id: 4001, full_name: "acme/widgets", archived: false },
			{ id: 4002, full_name: "acme/gadgets", archived: false },
		]);

		const result = await apply_installation_event(db, provider, installation_payload(910100));
		expect(result.ok).toBe(true);
		if (!result.ok) throw result.error;
		expect(result.value).toEqual({ status: "applied", event: "installation.created" });

		const resolution = await resolve(db, 910100);
		expect(resolution.kind).toBe("unclaimed");
		if (resolution.kind !== "unclaimed") throw new Error("expected unclaimed");
		expect(resolution.installation.account_login).toBe("acme");
		expect(resolution.installation.permissions).toEqual({ issues: "write", contents: "read" });

		// bookkeeping only: no provider paging for an unclaimed row
		expect(await db.select().from(github_repo_sync).where(eq(github_repo_sync.installation_id, 910100))).toHaveLength(
			0,
		);
		expect(provider.count("installation_repos")).toBe(0);
	});

	test("created for a CLAIMED row pages the provider and rebinds through bind_repo_sync", async () => {
		const db = create_test_db();
		const provider = new InMemoryGitHubAppProvider({ state: in_memory_state() });
		const { installation } = await seed_mapped_project(db, {});
		const installation_id = installation.installation_id;
		provider.state.installations.set(installation_id, {
			id: installation_id,
			account: { id: installation_id, login: "acme", type: "User" },
			repository_selection: "all",
			permissions: { issues: "write" },
			suspended_at: null,
		});
		provider.state.repos.set(installation_id, [
			{ id: 4001, full_name: "acme/widgets", archived: false },
			{ id: 4002, full_name: "acme/gadgets", archived: false },
		]);

		const result = await apply_installation_event(db, provider, installation_payload(installation_id));
		expect(result.ok).toBe(true);
		const sync_rows = await db
			.select()
			.from(github_repo_sync)
			.where(eq(github_repo_sync.installation_id, installation_id));
		expect(sync_rows.map((r) => r.repo).toSorted()).toEqual(["acme/gadgets", "acme/widgets"]);
		expect(provider.count("installation_repos")).toBe(1);
	});

	test("created with payload repositories seeds without provider calls (any claim state)", async () => {
		const db = create_test_db();
		const provider = new InMemoryGitHubAppProvider({ state: in_memory_state() });

		const result = await apply_installation_event(
			db,
			provider,
			installation_payload(910101, { repositories: [{ ...repo_ref(4101, "acme/payload-seed"), private: true }] }),
		);
		expect(result.ok).toBe(true);
		const sync_rows = await db.select().from(github_repo_sync).where(eq(github_repo_sync.installation_id, 910101));
		expect(sync_rows.map((r) => r.repo)).toEqual(["acme/payload-seed"]);
		expect(sync_rows[0]?.private).toBe(true);
		expect(provider.count("installation_repos")).toBe(0);
	});

	test("created never clobbers an existing claim", async () => {
		const db = create_test_db();
		const provider = new InMemoryGitHubAppProvider({ state: in_memory_state() });
		const { installation } = await seed_mapped_project(db, {});
		const installation_id = installation.installation_id;

		const result = await apply_installation_event(db, provider, installation_payload(installation_id));
		expect(result.ok).toBe(true);
		const resolution = await resolve(db, installation_id);
		expect(resolution.kind).toBe("claimed");
		if (resolution.kind !== "claimed") throw new Error("expected claimed");
		expect(resolution.installation.user_id).toBe(installation.user_id);
		expect(resolution.installation.claimed_at).toBe(installation.claimed_at);
	});

	test("suspend / unsuspend flips resolve; deleted releases the claim, detaches and clears mappings", async () => {
		const db = create_test_db();
		const provider = new InMemoryGitHubAppProvider({ state: in_memory_state() });
		const { installation, project } = await seed_mapped_project(db, {});
		const installation_id = installation.installation_id;

		// an attached mirror + a mapped sync row to detach/clear
		const tenant = { installation_id, user_id: installation.user_id ?? "" };
		const created = await upsert_mirror(db, tenant, make_issue({ repo_id: 4200, number: 7 }), project, webhook_opts);
		if (!created.ok) throw created.error;
		const task_id = created.value.task.id;
		// upsert_mirror's budget consume binds the sync row; give it a mapping + cursors
		await db
			.update(github_repo_sync)
			.set({
				project_id: project.id,
				etag: "W/1",
				since: "2026-12-14T00:00:00Z",
				backfilled_at: "2026-12-14T00:00:00Z",
				backfill_page: 3,
			})
			.where(eq(github_repo_sync.repo_id, 4200));

		const suspend = await apply_installation_event(db, provider, {
			action: "suspend",
			installation: { id: installation_id, account: null, repository_selection: "all", permissions: {} },
		});
		expect(suspend.ok).toBe(true);
		expect((await resolve(db, installation_id)).kind).toBe("suspended");

		const unsuspend = await apply_installation_event(db, provider, {
			action: "unsuspend",
			installation: { id: installation_id, account: null, repository_selection: "all", permissions: {} },
		});
		expect(unsuspend.ok).toBe(true);
		expect((await resolve(db, installation_id)).kind).toBe("claimed");
		expect((await mirror_of(db, task_id))?.detached_at).toBeNull();

		const deleted = await apply_installation_event(db, provider, {
			action: "deleted",
			installation: { id: installation_id, account: null, repository_selection: "all", permissions: {} },
		});
		expect(deleted.ok).toBe(true);
		const after_delete = await resolve(db, installation_id);
		expect(after_delete.kind).toBe("deleted");
		expect((await mirror_of(db, task_id))?.detached_at).not.toBeNull();
		// claim-scoped state died with the claim (AD-22)
		const sync = await db.select().from(github_repo_sync).where(eq(github_repo_sync.repo_id, 4200));
		expect(sync[0]?.project_id).toBeNull();
		expect(sync[0]?.etag).toBeNull();
		expect(sync[0]?.since).toBeNull();
		expect(sync[0]?.backfilled_at).toBeNull();
		expect(sync[0]?.backfill_page).toBeNull();
		// the task itself stays (nothing is deleted — mirrors just unlock)
		const rows = await db.select().from(task).where(eq(task.id, task_id));
		expect(rows[0]?.deleted).toBe(false);
	});

	test("new_permissions_accepted refreshes permissions", async () => {
		const db = create_test_db();
		const provider = new InMemoryGitHubAppProvider({ state: in_memory_state() });
		const { installation } = await seed_mapped_project(db, {});

		const result = await apply_installation_event(db, provider, {
			action: "new_permissions_accepted",
			installation: {
				id: installation.installation_id,
				account: null,
				repository_selection: "all",
				permissions: { issues: "write", contents: "read", pull_requests: "read" },
			},
		});
		expect(result.ok).toBe(true);
		const resolution = await resolve(db, installation.installation_id);
		if (resolution.kind !== "claimed") throw new Error("expected claimed");
		expect(resolution.installation.permissions).toEqual({ issues: "write", contents: "read", pull_requests: "read" });
	});

	test("installation_repositories added seeds + un-removes; removed is state-checked and idempotent", async () => {
		const db = create_test_db();
		const provider = new InMemoryGitHubAppProvider({ state: in_memory_state() });
		const { installation, project } = await seed_mapped_project(db, {});
		const installation_id = installation.installation_id;
		await seed_repo_sync(db, { installation_id, repo: "acme/widgets", repo_id: 4300, project_id: project.id });

		const created = await upsert_mirror(
			db,
			{ installation_id, user_id: installation.user_id ?? "" },
			make_issue({ repo_id: 4300, number: 3 }),
			project,
			webhook_opts,
		);
		if (!created.ok) throw created.error;
		const task_id = created.value.task.id;

		const added = await apply_installation_event(
			db,
			provider,
			repositories_payload(installation_id, "added", [{ ...repo_ref(4301, "acme/new-repo"), private: false }]),
		);
		expect(added.ok).toBe(true);
		const added_rows = await db
			.select()
			.from(github_repo_sync)
			.where(eq(github_repo_sync.installation_id, installation_id));
		expect(added_rows.map((r) => r.repo_id).toSorted()).toEqual([4300, 4301]);
		expect(added_rows.find((r) => r.repo_id === 4301)?.private).toBe(false);

		const removed = await apply_installation_event(
			db,
			provider,
			repositories_payload(installation_id, "removed", [repo_ref(4300, "acme/widgets")]),
		);
		expect(removed.ok).toBe(true);
		const after = await db.select().from(github_repo_sync).where(eq(github_repo_sync.repo_id, 4300));
		expect(after[0]?.removed_at).not.toBeNull();
		// the mirrors detach
		expect((await mirror_of(db, task_id))?.detached_at).not.toBeNull();

		// a REPLAYED removal (L3) is a typed applied no-op: no second detach, no error
		const replayed = await apply_installation_event(
			db,
			provider,
			repositories_payload(installation_id, "removed", [repo_ref(4300, "acme/widgets")]),
		);
		expect(replayed.ok).toBe(true);
		if (!replayed.ok) throw replayed.error;
		expect(replayed.value).toEqual({ status: "applied", event: "installation_repositories.removed" });
		const twice = await db.select().from(github_repo_sync).where(eq(github_repo_sync.repo_id, 4300));
		expect(twice[0]?.removed_at).toBe(after[0]?.removed_at);

		// re-adding un-removes
		const re_added = await apply_installation_event(
			db,
			provider,
			repositories_payload(installation_id, "added", [repo_ref(4300, "acme/widgets")]),
		);
		if (!re_added.ok) throw re_added.error;
		const rows = await db.select().from(github_repo_sync).where(eq(github_repo_sync.repo_id, 4300));
		expect(rows[0]?.removed_at).toBeNull();
		// the row stayed bound to this installation, so the mapping survives
		expect(rows[0]?.project_id).toBe(project.id);
	});

	test("NEGATIVE: a removal replay from an installation that no longer holds the repo does not steal it", async () => {
		const db = create_test_db();
		const provider = new InMemoryGitHubAppProvider({ state: in_memory_state() });
		const { installation, project } = await seed_mapped_project(db, {});
		const installation_id = installation.installation_id;
		await seed_repo_sync(db, { installation_id, repo: "acme/widgets", repo_id: 4310, project_id: project.id });

		// a STALE event from another installation (a transfer already rebound the row)
		const other = await seed_installation(db, { user_id: (await seed_user(db)).id });
		const stale = await apply_installation_event(
			db,
			provider,
			repositories_payload(other.installation_id, "removed", [repo_ref(4310, "acme/widgets")]),
		);
		expect(stale.ok).toBe(true);
		const rows = await db.select().from(github_repo_sync).where(eq(github_repo_sync.repo_id, 4310));
		expect(rows[0]?.installation_id).toBe(installation_id);
		expect(rows[0]?.removed_at).toBeNull();
	});

	test("repository renamed updates the sync row name", async () => {
		const db = create_test_db();
		const provider = new InMemoryGitHubAppProvider({ state: in_memory_state() });
		const { installation } = await seed_mapped_project(db, {});
		await seed_repo_sync(db, {
			installation_id: installation.installation_id,
			repo: "acme/old-name",
			repo_id: 4400,
		});

		const result = await apply_installation_event(db, provider, {
			action: "renamed",
			installation: { id: installation.installation_id },
			repository: repo_ref(4400, "acme/new-name"),
		});
		expect(result.ok).toBe(true);
		const rows = await db.select().from(github_repo_sync).where(eq(github_repo_sync.repo_id, 4400));
		expect(rows[0]?.repo).toBe("acme/new-name");
	});

	test("repository transferred: the sync row's installation sees the repo leave → removed + detached (idempotent)", async () => {
		const db = create_test_db();
		const provider = new InMemoryGitHubAppProvider({ state: in_memory_state() });
		const { installation, project } = await seed_mapped_project(db, { repo_id: 4500 });
		const installation_id = installation.installation_id;
		const tenant = { installation_id, user_id: installation.user_id ?? "" };
		const created = await upsert_mirror(db, tenant, make_issue({ repo_id: 4500, number: 2 }), project, webhook_opts);
		if (!created.ok) throw created.error;
		const task_id = created.value.task.id;
		// the budget consume already bound the sync row; map it
		await db.update(github_repo_sync).set({ project_id: project.id }).where(eq(github_repo_sync.repo_id, 4500));

		// delivered to the installation whose account the repo LEFT (payload owner = new owner)
		const left = await apply_installation_event(
			db,
			provider,
			transferred_payload(installation_id, 4500, "acme/widgets", "newowner"),
		);
		expect(left.ok).toBe(true);
		const rows = await db.select().from(github_repo_sync).where(eq(github_repo_sync.repo_id, 4500));
		expect(rows[0]?.removed_at).not.toBeNull();
		expect(rows[0]?.installation_id).toBe(installation_id);
		expect((await mirror_of(db, task_id))?.detached_at).not.toBeNull();

		// a replay is idempotent
		const replay = await apply_installation_event(
			db,
			provider,
			transferred_payload(installation_id, 4500, "acme/widgets", "newowner"),
		);
		expect(replay.ok).toBe(true);
	});

	test("repository transferred: the RECEIVING installation takes the repo over and detaches other installations' mirrors", async () => {
		const db = create_test_db();
		const provider = new InMemoryGitHubAppProvider({ state: in_memory_state() });
		const a = await seed_mapped_project(db, { repo_id: 4501 });
		const b = await seed_mapped_project(db, { repo_id: 4501 });
		const a_id = a.installation.installation_id;
		const b_id = b.installation.installation_id;
		// distinguishable account logins for the payload-owner check
		await db
			.update(github_installation)
			.set({ account_login: "a-owner" })
			.where(eq(github_installation.installation_id, a_id));
		await db
			.update(github_installation)
			.set({ account_login: "b-owner" })
			.where(eq(github_installation.installation_id, b_id));

		// A's sync row + active mirror
		const a_tenant = { installation_id: a_id, user_id: a.installation.user_id ?? "" };
		const created = await upsert_mirror(
			db,
			a_tenant,
			make_issue({ repo_id: 4501, number: 4 }),
			a.project,
			webhook_opts,
		);
		if (!created.ok) throw created.error;
		const a_task_id = created.value.task.id;
		await db
			.update(github_repo_sync)
			.set({ project_id: a.project.id, etag: "W/1", since: "2026-12-14T00:00:00Z" })
			.where(eq(github_repo_sync.repo_id, 4501));

		// the receiving installation is B (payload owner = B's account) → the row
		// rebinds to B and drops A's mapping
		const received = await apply_installation_event(
			db,
			provider,
			transferred_payload(b_id, 4501, "acme/widgets", "b-owner"),
		);
		expect(received.ok).toBe(true);
		const rows = await db.select().from(github_repo_sync).where(eq(github_repo_sync.repo_id, 4501));
		expect(rows).toHaveLength(1);
		expect(rows[0]?.installation_id).toBe(b_id);
		expect(rows[0]?.project_id).toBeNull();
		expect(rows[0]?.etag).toBeNull();
		expect(rows[0]?.since).toBeNull();
		// A's active mirror under the OLD installation detached
		expect((await mirror_of(db, a_task_id))?.detached_at).not.toBeNull();

		// either delivery order converges: the same event delivered to A (whose
		// account no longer owns the repo) is a typed no-op — it cannot steal
		// the row back
		const a_delivery = await apply_installation_event(
			db,
			provider,
			transferred_payload(a_id, 4501, "acme/widgets", "b-owner"),
		);
		expect(a_delivery.ok).toBe(true);
		if (!a_delivery.ok) throw a_delivery.error;
		expect(a_delivery.value).toEqual({ status: "ignored", reason: "repository_transferred_not_receiver" });
		const after = await db.select().from(github_repo_sync).where(eq(github_repo_sync.repo_id, 4501));
		expect(after[0]?.installation_id).toBe(b_id);
	});

	test("unrecognised payloads and unknown installations are typed no-ops", async () => {
		const db = create_test_db();
		const provider = new InMemoryGitHubAppProvider({ state: in_memory_state() });

		const garbage = await apply_installation_event(db, provider, { hello: "world" });
		expect(garbage.ok).toBe(true);
		if (!garbage.ok) throw garbage.error;
		expect(garbage.value).toEqual({ status: "ignored", reason: "unrecognised_lifecycle_payload" });

		const unknown_delete = await apply_installation_event(db, provider, {
			action: "deleted",
			installation: { id: 999999, account: null, repository_selection: "all", permissions: {} },
		});
		if (!unknown_delete.ok) throw unknown_delete.error;
		expect(unknown_delete.value).toEqual({ status: "ignored", reason: "unknown_installation" });

		const unknown_repos = await apply_installation_event(
			db,
			provider,
			repositories_payload(999999, "added", [repo_ref(4500)]),
		);
		if (!unknown_repos.ok) throw unknown_repos.error;
		expect(unknown_repos.value).toEqual({ status: "ignored", reason: "unknown_installation" });

		const bot_account = await apply_installation_event(
			db,
			provider,
			installation_payload(910200, { account_type: "Bot" }),
		);
		if (!bot_account.ok) throw bot_account.error;
		expect(bot_account.value).toEqual({ status: "ignored", reason: "unsupported_account_type" });
	});
});

// ---------------------------------------------------------------------------
// claim release + purge (AD-22 contracts)
// ---------------------------------------------------------------------------

describe("release_claim + purge_unclaimed", () => {
	test("NEGATIVE: release_claim unclaims, detaches and clears every sync row's mapping — idempotently", async () => {
		const db = create_test_db();
		const { installation, project } = await seed_mapped_project(db, { repo_id: 4600 });
		const installation_id = installation.installation_id;
		const tenant = { installation_id, user_id: installation.user_id ?? "" };
		const created = await upsert_mirror(db, tenant, make_issue({ repo_id: 4600, number: 1 }), project, webhook_opts);
		if (!created.ok) throw created.error;
		const task_id = created.value.task.id;
		await db
			.update(github_repo_sync)
			.set({
				project_id: project.id,
				etag: "W/1",
				since: "2026-12-14T00:00:00Z",
				backfilled_at: "2026-12-14T00:00:00Z",
				backfill_page: 2,
			})
			.where(eq(github_repo_sync.repo_id, 4600));

		const released = await release_claim(db, installation_id, "membership_lost");
		if (!released.ok) throw released.error;
		expect(released.value.released).toBe(true);
		expect(released.value.detached).toBe(1);
		expect(released.value.reason).toBe("membership_lost");

		const rows = await db
			.select()
			.from(github_installation)
			.where(eq(github_installation.installation_id, installation_id));
		expect(rows[0]?.user_id).toBeNull();
		expect(rows[0]?.claimed_at).toBeNull();
		expect(rows[0]?.claimed_login).toBeNull();

		const sync = await db.select().from(github_repo_sync).where(eq(github_repo_sync.repo_id, 4600));
		expect(sync[0]?.project_id).toBeNull();
		expect(sync[0]?.etag).toBeNull();
		expect(sync[0]?.since).toBeNull();
		expect(sync[0]?.backfilled_at).toBeNull();
		expect(sync[0]?.backfill_page).toBeNull();
		expect((await mirror_of(db, task_id))?.detached_at).not.toBeNull();
		// the mirror's task is an ordinary unlocked task now
		const tasks = await db.select().from(task).where(eq(task.id, task_id));
		expect(tasks[0]?.deleted).toBe(false);

		// idempotent second release: nothing claimed, nothing detached
		const again = await release_claim(db, installation_id, "membership_lost");
		if (!again.ok) throw again.error;
		expect(again.value.released).toBe(false);
		expect(again.value.detached).toBe(0);
	});

	test("disconnect goes through release_claim", async () => {
		const db = create_test_db();
		const { installation, project } = await seed_mapped_project(db, { repo_id: 4601 });
		const installation_id = installation.installation_id;
		const tenant = { installation_id, user_id: installation.user_id ?? "" };
		await upsert_mirror(db, tenant, make_issue({ repo_id: 4601, number: 1 }), project, webhook_opts);
		await db.update(github_repo_sync).set({ project_id: project.id }).where(eq(github_repo_sync.repo_id, 4601));

		const result = await disconnect(db, installation.user_id ?? "", installation_id);
		if (!result.ok) throw result.error;
		expect(result.value.released).toBe(true);
		expect(result.value.detached).toBe(1);
		const rows = await db.select().from(github_repo_sync).where(eq(github_repo_sync.repo_id, 4601));
		expect(rows[0]?.project_id).toBeNull();
	});

	test("NEGATIVE: disconnect on someone else's installation is a 404-shaped not_found", async () => {
		const db = create_test_db();
		const { installation } = await seed_mapped_project(db, {});
		const stranger = await seed_user(db);
		const result = await disconnect(db, stranger.id, installation.installation_id);
		expect(result.ok).toBe(false);
		if (result.ok) throw result.error;
		expect(result.error.kind).toBe("not_found");
	});

	test("purge_unclaimed deletes only old never-claimed rows without mirrors", async () => {
		const db = create_test_db();
		const stale = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
		// an old unclaimed row, created beyond the TTL
		await seed_installation(db, { installation_id: 910300, user_id: null });
		await db
			.update(github_installation)
			.set({ created_at: stale.toISOString() })
			.where(eq(github_installation.installation_id, 910300));

		// a fresh unclaimed row (within the TTL) survives
		await seed_installation(db, { installation_id: 910301, user_id: null });

		// an old unclaimed row that CARRIES a detached mirror survives (FK history)
		const { installation: holder, project } = await seed_mapped_project(db, { repo_id: 4602 });
		const holder_id = holder.installation_id;
		const tenant = { installation_id: holder_id, user_id: holder.user_id ?? "" };
		const created = await upsert_mirror(db, tenant, make_issue({ repo_id: 4602, number: 1 }), project, webhook_opts);
		if (!created.ok) throw created.error;
		await release_claim(db, holder_id, "disconnect");
		await db
			.update(github_installation)
			.set({ created_at: stale.toISOString() })
			.where(eq(github_installation.installation_id, holder_id));

		const purged = await purge_unclaimed(db, new Date());
		if (!purged.ok) throw purged.error;
		expect(purged.value.purged).toBe(1);
		const remaining = await db.select().from(github_installation);
		expect(remaining.map((row) => row.installation_id).toSorted()).toEqual([holder_id, 910301].toSorted());
	});
});
