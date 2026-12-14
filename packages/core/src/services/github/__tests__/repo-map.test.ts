import { describe, expect, test } from "bun:test";
import { project, github_repo_sync } from "@devpad/schema/database/schema";
import { eq } from "drizzle-orm";
import { normalise_repo_url, resolve } from "../repo-map.js";
import { create_test_db, seed_installation, seed_mapped_project, seed_project, seed_user } from "./helpers.js";

describe("normalise_repo_url", () => {
	test("reduces every GitHub URL shape to owner/name", () => {
		expect(normalise_repo_url("https://github.com/acme/widgets")).toBe("acme/widgets");
		expect(normalise_repo_url("https://github.com/acme/widgets.git")).toBe("acme/widgets");
		expect(normalise_repo_url("https://github.com/acme/widgets/")).toBe("acme/widgets");
		expect(normalise_repo_url("git@github.com:acme/widgets.git")).toBe("acme/widgets");
		expect(normalise_repo_url("acme/widgets")).toBe("acme/widgets");
		expect(normalise_repo_url("HTTPS://GitHub.com/ACME/Widgets")).toBe("acme/widgets");
	});

	test("rejects non-repo strings", () => {
		expect(normalise_repo_url(null)).toBeNull();
		expect(normalise_repo_url("")).toBeNull();
		expect(normalise_repo_url("   ")).toBeNull();
		expect(normalise_repo_url("https://github.com/acme")).toBeNull();
		expect(normalise_repo_url("just words")).toBeNull();
	});
});

describe("repo_map.resolve", () => {
	test("maps by repo_id to the claimed installation owner's project", async () => {
		const db = create_test_db();
		const { installation, project: mapped } = await seed_mapped_project(db, { repo_id: 5001 });
		const repository = { id: 5001, name: "widgets", full_name: "acme/widgets" };

		const resolution = await resolve(db, installation, repository);

		expect(resolution.kind).toBe("mapped");
		if (resolution.kind === "mapped") {
			expect(resolution.project.id).toBe(mapped.id);
			expect(resolution.backfilled_repo_id).toBe(false);
		}
	});

	test("unclaimed or deleted installations resolve to not_claimed", async () => {
		const db = create_test_db();
		const unclaimed = await seed_installation(db, {});
		const deleted = await seed_installation(db, {
			user_id: (await seed_user(db)).id,
			deleted_at: new Date().toISOString(),
		});
		const repository = { id: 5002, name: "widgets", full_name: "acme/widgets" };

		expect((await resolve(db, unclaimed, repository)).kind).toBe("not_claimed");
		expect((await resolve(db, deleted, repository)).kind).toBe("not_claimed");
	});

	test("a repo whose project belongs to another devpad user is unmapped", async () => {
		const db = create_test_db();
		const other_owner = await seed_user(db);
		await seed_project(db, other_owner.id, { repo_id: 5003, repo_url: "https://github.com/acme/widgets" });
		const { installation } = await seed_mapped_project(db, {});
		const repository = { id: 5003, name: "widgets", full_name: "acme/widgets" };

		expect((await resolve(db, installation, repository)).kind).toBe("unmapped");
	});

	test("repo_url fallback maps and backfills repo_id", async () => {
		const db = create_test_db();
		const { installation, project: mapped } = await seed_mapped_project(db, {
			repo_id: null,
			repo_url: "https://github.com/acme/widgets.git",
		});
		const repository = { id: 5004, name: "widgets", full_name: "acme/widgets" };

		const resolution = await resolve(db, installation, repository);

		expect(resolution.kind).toBe("mapped");
		if (resolution.kind === "mapped") {
			expect(resolution.project.id).toBe(mapped.id);
			expect(resolution.backfilled_repo_id).toBe(true);
		}
		const rows = await db.select().from(project).where(eq(project.id, mapped.id));
		expect(rows[0]?.repo_id).toBe(5004);
	});

	test("a project with a different repo_id never matches by repo_url", async () => {
		const db = create_test_db();
		await seed_mapped_project(db, { repo_id: 5005, repo_url: "https://github.com/acme/widgets" });
		const { installation } = await seed_mapped_project(db, {});
		const repository = { id: 9999, name: "widgets", full_name: "acme/widgets" };

		expect((await resolve(db, installation, repository)).kind).toBe("unmapped");
	});

	test("two tenants with the same repo name never cross-map", async () => {
		const db = create_test_db();
		const tenant_a = await seed_mapped_project(db, { repo_id: 6001 });
		const tenant_b = await seed_mapped_project(db, { repo_id: 6002 });
		// Same *name*, different GitHub accounts → different repo ids.
		const repo_a = { id: 6001, name: "widgets", full_name: "acme/widgets" };
		const repo_b = { id: 6002, name: "widgets", full_name: "beta/widgets" };

		const for_a = await resolve(db, tenant_a.installation, repo_a);
		const for_b = await resolve(db, tenant_b.installation, repo_b);

		expect(for_a.kind).toBe("mapped");
		expect(for_b.kind).toBe("mapped");
		if (for_a.kind === "mapped" && for_b.kind === "mapped") {
			expect(for_a.project.id).toBe(tenant_a.project.id);
			expect(for_b.project.id).toBe(tenant_b.project.id);
		}
	});

	test("soft-deleted projects never map", async () => {
		const db = create_test_db();
		const { installation, project: mapped } = await seed_mapped_project(db, { repo_id: 6003 });
		await db.update(project).set({ deleted: true }).where(eq(project.id, mapped.id));

		expect((await resolve(db, installation, { id: 6003, name: "widgets", full_name: "acme/widgets" })).kind).toBe(
			"unmapped",
		);
	});

	test("keeps github_repo_sync.project_id and repo name current", async () => {
		const db = create_test_db();
		const { installation, project: mapped } = await seed_mapped_project(db, { repo_id: 6004 });

		await resolve(db, installation, { id: 6004, name: "widgets", full_name: "acme/widgets" });
		let sync_rows = await db.select().from(github_repo_sync).where(eq(github_repo_sync.repo_id, 6004));
		expect(sync_rows[0]?.project_id).toBe(mapped.id);
		expect(sync_rows[0]?.repo).toBe("acme/widgets");

		await resolve(db, installation, { id: 6004, name: "gadgets", full_name: "acme/gadgets" });
		sync_rows = await db.select().from(github_repo_sync).where(eq(github_repo_sync.repo_id, 6004));
		expect(sync_rows[0]?.repo).toBe("acme/gadgets");
		expect(sync_rows[0]?.installation_id).toBe(installation.installation_id);
	});

	test("an unmapped repo still gets a sync row with a null project", async () => {
		const db = create_test_db();
		const { installation } = await seed_mapped_project(db, {});

		await resolve(db, installation, { id: 6005, name: "widgets", full_name: "acme/widgets" });

		const sync_rows = await db.select().from(github_repo_sync).where(eq(github_repo_sync.repo_id, 6005));
		expect(sync_rows[0]?.installation_id).toBe(installation.installation_id);
		expect(sync_rows[0]?.project_id).toBeNull();
	});

	test("not_claimed installations do not write sync rows", async () => {
		const db = create_test_db();
		const unclaimed = await seed_installation(db, {});

		await resolve(db, unclaimed, { id: 6006, name: "widgets", full_name: "acme/widgets" });

		expect(await db.select().from(github_repo_sync).where(eq(github_repo_sync.repo_id, 6006))).toHaveLength(0);
	});

	test("suspended installations resolve to suspended and write nothing", async () => {
		const db = create_test_db();
		const owner = await seed_user(db);
		const suspended = await seed_installation(db, { user_id: owner.id, suspended_at: new Date().toISOString() });

		const resolution = await resolve(db, suspended, { id: 6007, name: "widgets", full_name: "acme/widgets" });

		expect(resolution.kind).toBe("suspended");
		expect(await db.select().from(github_repo_sync).where(eq(github_repo_sync.repo_id, 6007))).toHaveLength(0);
	});
});
