import { describe, expect, test } from "bun:test";
import { github_installation, github_repo_sync } from "@devpad/schema/database/schema";
import { eq } from "drizzle-orm";
import { InMemoryGitHubAppProvider, in_memory_state } from "../app-provider.js";
import { apply_installation_event, resolve } from "../installations.js";
import { upsert_mirror } from "../mirror.js";
import { create_test_db, make_issue, mirror_of, seed_installation, seed_mapped_project, seed_user } from "./helpers.js";

const installation_payload = (
	id: number,
	overrides: {
		account_type?: string;
		repository_selection?: string;
		permissions?: Record<string, string>;
		repositories?: Array<{ id: number; name: string; full_name: string }>;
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
	repos: Array<{ id: number; name: string; full_name: string }>,
) => ({
	action,
	installation: { id: installation_id },
	repositories_added: action === "added" ? repos : [],
	repositories_removed: action === "removed" ? repos : [],
});

const repo_ref = (id: number, full_name = "acme/widgets") => ({
	id,
	name: full_name.split("/")[1] ?? "widgets",
	full_name,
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
		const deleted = await resolve(db, 910051);
		expect(deleted.kind).toBe("deleted");
		if (deleted.kind !== "deleted") throw new Error("expected deleted");
		expect(deleted.installation.account_login).toBe("acme");
	});
});

describe("apply_installation_event", () => {
	test("created → unclaimed row + provider-seeded sync rows", async () => {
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

		const sync_rows = await db.select().from(github_repo_sync).where(eq(github_repo_sync.installation_id, 910100));
		expect(sync_rows.map((r) => r.repo).toSorted()).toEqual(["acme/gadgets", "acme/widgets"]);
		expect(sync_rows.every((r) => r.project_id === null)).toBe(true);
		expect(sync_rows.every((r) => r.removed_at === null)).toBe(true);
	});

	test("created with payload repositories seeds without provider calls", async () => {
		const db = create_test_db();
		const provider = new InMemoryGitHubAppProvider({ state: in_memory_state() });

		const result = await apply_installation_event(
			db,
			provider,
			installation_payload(910101, { repositories: [repo_ref(4101, "acme/payload-seed")] }),
		);
		expect(result.ok).toBe(true);
		const sync_rows = await db.select().from(github_repo_sync).where(eq(github_repo_sync.installation_id, 910101));
		expect(sync_rows.map((r) => r.repo)).toEqual(["acme/payload-seed"]);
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

	test("suspend / unsuspend flips resolve; deleted detaches mirrors", async () => {
		const db = create_test_db();
		const provider = new InMemoryGitHubAppProvider({ state: in_memory_state() });
		const { installation, project } = await seed_mapped_project(db, {});
		const installation_id = installation.installation_id;

		// an attached mirror to detach
		const created = await upsert_mirror(db, installation_id, make_issue({ repo_id: 4200, number: 7 }), project);
		if (!created.ok) throw created.error;
		const task_id = created.value.task.id;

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

	test("installation_repositories added seeds; removed marks + detaches", async () => {
		const db = create_test_db();
		const provider = new InMemoryGitHubAppProvider({ state: in_memory_state() });
		const { installation, project } = await seed_mapped_project(db, {});
		const installation_id = installation.installation_id;
		await db.insert(github_repo_sync).values({ repo_id: 4300, installation_id, repo: "acme/widgets" });

		const created = await upsert_mirror(db, installation_id, make_issue({ repo_id: 4300, number: 3 }), project);
		if (!created.ok) throw created.error;
		const task_id = created.value.task.id;

		const added = await apply_installation_event(
			db,
			provider,
			repositories_payload(installation_id, "added", [repo_ref(4301, "acme/new-repo")]),
		);
		expect(added.ok).toBe(true);
		const added_rows = await db
			.select()
			.from(github_repo_sync)
			.where(eq(github_repo_sync.installation_id, installation_id));
		expect(added_rows.map((r) => r.repo_id).toSorted()).toEqual([4300, 4301]);

		const removed = await apply_installation_event(
			db,
			provider,
			repositories_payload(installation_id, "removed", [repo_ref(4300, "acme/widgets")]),
		);
		expect(removed.ok).toBe(true);
		const after = await db.select().from(github_repo_sync).where(eq(github_repo_sync.repo_id, 4300));
		expect(after[0]?.removed_at).not.toBeNull();
		// the row's project mapping is preserved bookkeeping-wise, but the mirrors detach
		expect((await mirror_of(db, task_id))?.detached_at).not.toBeNull();
	});

	test("repository renamed updates the sync row name", async () => {
		const db = create_test_db();
		const provider = new InMemoryGitHubAppProvider({ state: in_memory_state() });
		const { installation } = await seed_mapped_project(db, {});
		await db.insert(github_repo_sync).values({
			repo_id: 4400,
			installation_id: installation.installation_id,
			repo: "acme/old-name",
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

	test("a removed-then-re-added repo un-removes and keeps its project mapping", async () => {
		const db = create_test_db();
		const provider = new InMemoryGitHubAppProvider({ state: in_memory_state() });
		const { installation, project } = await seed_mapped_project(db, {});
		const installation_id = installation.installation_id;
		await db.insert(github_repo_sync).values({
			repo_id: 4600,
			installation_id,
			repo: "acme/widgets",
			project_id: project.id,
		});

		const removed = await apply_installation_event(
			db,
			provider,
			repositories_payload(installation_id, "removed", [repo_ref(4600, "acme/widgets")]),
		);
		if (!removed.ok) throw removed.error;
		const re_added = await apply_installation_event(
			db,
			provider,
			repositories_payload(installation_id, "added", [repo_ref(4600, "acme/widgets")]),
		);
		if (!re_added.ok) throw re_added.error;
		const rows = await db.select().from(github_repo_sync).where(eq(github_repo_sync.repo_id, 4600));
		expect(rows[0]?.removed_at).toBeNull();
		expect(rows[0]?.project_id).toBe(project.id);
	});
});
