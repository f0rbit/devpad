import { describe, expect, test } from "bun:test";
import type { Database } from "@devpad/schema/database/types";
import type { GithubInstallation, GithubAccountType, Project, User } from "@devpad/schema";
import { github_repo_sync, project_release, task, task_issue, task_link } from "@devpad/schema/database/schema";
import { and, eq } from "drizzle-orm";
import type { GitHubIssue } from "../app-provider.js";
import { InMemoryGitHubAppProvider } from "../app-provider.js";
import { file_upstream } from "../file-upstream.js";
import { upsert_mirror } from "../mirror.js";
import { add_link } from "../../graph/graph.js";
import {
	create_test_db,
	make_issue,
	mirror_of,
	seed_installation,
	seed_project,
	seed_task,
	seed_user,
} from "./helpers.js";

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

let sync_counter = 5000;
const seed_sync = async (
	db: Database,
	opts: { installation_id: number; repo: string; project_id?: string | null; removed_at?: string | null },
): Promise<number> => {
	const repo_id = ++sync_counter;
	await db.insert(github_repo_sync).values({
		repo_id,
		installation_id: opts.installation_id,
		repo: opts.repo,
		project_id: opts.project_id ?? null,
		removed_at: opts.removed_at ?? null,
	});
	return repo_id;
};

type Fixture = {
	db: Database;
	provider: InMemoryGitHubAppProvider;
	caller: User;
	other: User;
	installation: GithubInstallation;
	project: Project;
	consumer_project: Project;
	target_repo_id: number;
};

const APP_SLUG = "devpad-test";

const setup = async (overrides: { account_type?: GithubAccountType } = {}): Promise<Fixture> => {
	const db = create_test_db();
	const caller = await seed_user(db, { name: "caller" });
	const other = await seed_user(db, { name: "other" });
	const installation = await seed_installation(db, {
		user_id: caller.id,
		account_login: "acme",
		account_type: overrides.account_type ?? "Organization",
	});
	const project = await seed_project(db, caller.id, { name: "Widgets" });
	const consumer_project = await seed_project(db, caller.id, { name: "Consumer" });
	const target_repo_id = await seed_sync(db, {
		installation_id: installation.installation_id,
		repo: "acme/widgets",
		project_id: project.id,
	});
	return {
		db,
		provider: new InMemoryGitHubAppProvider(),
		caller,
		other,
		installation,
		project,
		consumer_project,
		target_repo_id,
	};
};

const request_of = (fx: Fixture, overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
	target_repo: "acme/widgets",
	title: "Fix the frobnicator",
	body: "It frobnicates too hard",
	consumer: { project_id: fx.consumer_project.id },
	...overrides,
});

const fake_issue = (number: number, title: string): GitHubIssue => ({
	id: number * 10,
	number,
	node_id: `I_${String(number)}`,
	title,
	body: "Upstream body",
	state: "open",
	state_reason: null,
	labels: [],
	author_login: null,
	author_association: "none",
	comments: 0,
	html_url: `https://github.test.invalid/acme/widgets/issues/${String(number)}`,
	updated_at: "2026-12-14T10:00:00Z",
	closed_at: null,
	is_pull_request: false,
});

const blocks_links = async (db: Database, src_id: string) =>
	db
		.select()
		.from(task_link)
		.where(and(eq(task_link.src_id, src_id), eq(task_link.kind, "blocks")));

const tasks_in = async (db: Database, project_id: string) =>
	db.select().from(task).where(eq(task.project_id, project_id));

// ---------------------------------------------------------------------------
// filing
// ---------------------------------------------------------------------------

describe("file_upstream — filing", () => {
	test("files into an org installation the caller owns: one issue, mirror, link, footer", async () => {
		const fx = await setup();
		expect(fx.installation.account_type).toBe("Organization");

		const result = await file_upstream(fx.db, fx.provider, fx.caller.id, request_of(fx), APP_SLUG);
		expect(result.ok).toBe(true);
		if (!result.ok) throw result.error;
		expect(result.value.kind).toBe("filed");
		if (result.value.kind !== "filed") throw new Error("unreachable");
		expect(fx.provider.count("issue_create")).toBe(1);
		expect(fx.provider.count()).toBe(1);

		const mirror = await mirror_of(fx.db, result.value.task.id);
		expect(mirror?.repo).toBe("acme/widgets");
		expect(mirror?.repo_id).toBe(fx.target_repo_id);
		expect(mirror?.state).toBe("open");
		expect(mirror?.complete_on).toBe("closed");
		expect(mirror?.installation_id).toBe(fx.installation.installation_id);

		expect(result.value.consumer_task?.title).toBe("waiting on acme/widgets#1");
		const links = await blocks_links(fx.db, result.value.task.id);
		expect(links.map((link) => link.dst_id)).toContain(result.value.consumer_task?.id);

		const issue = fx.provider.state.issues.get("acme/widgets")?.[0];
		expect(issue?.body).toContain("Filed from");
		expect(issue?.body).toContain("devpad");
	});

	test("a duplicate returns duplicates with 0 provider calls and creates nothing", async () => {
		const fx = await setup();
		const seeded = await upsert_mirror(
			fx.db,
			fx.installation.installation_id,
			make_issue({
				repo_id: fx.target_repo_id,
				repo: "acme/widgets",
				number: 7,
				title: "Fix the frobnicator",
				body: "It frobnicates too hard",
			}),
			fx.project,
		);
		if (!seeded.ok) throw seeded.error;

		const result = await file_upstream(fx.db, fx.provider, fx.caller.id, request_of(fx), APP_SLUG);
		expect(result.ok).toBe(true);
		if (!result.ok) throw result.error;
		if (result.value.kind !== "duplicates") throw new Error(`expected duplicates, got ${result.value.kind}`);
		expect(result.value.candidates).toHaveLength(1);
		expect(result.value.candidates[0]).toMatchObject({ task_id: seeded.value.task.id, score: 1 });
		expect(result.value.candidates[0].issue).toEqual({ type: "issue", repo: "acme/widgets", number: 7 });
		expect(fx.provider.count()).toBe(0);
		expect(await tasks_in(fx.db, fx.project.id)).toHaveLength(1);
		expect(await tasks_in(fx.db, fx.consumer_project.id)).toHaveLength(0);
	});

	test("filing into another user's installed repo returns repo_not_installed with 0 provider calls", async () => {
		const fx = await setup();
		const foreign = await seed_installation(fx.db, { user_id: fx.other.id, account_login: "otherco" });
		await seed_sync(fx.db, { installation_id: foreign.installation_id, repo: "otherco/secret" });

		const result = await file_upstream(
			fx.db,
			fx.provider,
			fx.caller.id,
			request_of(fx, { target_repo: "otherco/secret" }),
			APP_SLUG,
		);
		expect(result.ok).toBe(false);
		if (result.ok || result.error.kind !== "repo_not_installed") throw new Error("expected repo_not_installed");
		expect(result.error.repo).toBe("otherco/secret");
		expect(result.error.install_url).toContain(`/apps/${APP_SLUG}/`);
		expect(fx.provider.count()).toBe(0);
	});

	test("unclaimed, suspended and removed repos are repo_not_installed", async () => {
		const fx = await setup();

		const unclaimed = await seed_installation(fx.db, { user_id: null, account_login: "ghost" });
		await seed_sync(fx.db, { installation_id: unclaimed.installation_id, repo: "ghost/repo" });
		const suspended = await seed_installation(fx.db, { user_id: fx.caller.id, suspended_at: "2026-12-14T00:00:00Z" });
		await seed_sync(fx.db, { installation_id: suspended.installation_id, repo: "acme/frozen" });
		await seed_sync(fx.db, {
			installation_id: fx.installation.installation_id,
			repo: "acme/gone",
			removed_at: "2026-12-14T00:00:00Z",
		});

		for (const repo of ["ghost/repo", "acme/frozen", "acme/gone"]) {
			const result = await file_upstream(
				fx.db,
				fx.provider,
				fx.caller.id,
				request_of(fx, { target_repo: repo }),
				APP_SLUG,
			);
			expect(result.ok).toBe(false);
			if (result.ok) throw result.error;
			expect(result.error.kind).toBe("repo_not_installed");
		}
		expect(fx.provider.count()).toBe(0);
	});

	test("released mode on a repo with no releases warns, still files, and adds 0 extra calls", async () => {
		const fx = await setup();

		const plain = await file_upstream(fx.db, fx.provider, fx.caller.id, request_of(fx), APP_SLUG);
		expect(plain.ok).toBe(true);
		const calls_before = fx.provider.count();

		const warned = await file_upstream(
			fx.db,
			fx.provider,
			fx.caller.id,
			request_of(fx, { force_new: true, complete_on: "released" }),
			APP_SLUG,
		);
		expect(warned.ok).toBe(true);
		if (!warned.ok) throw warned.error;
		if (warned.value.kind !== "filed") throw new Error(`expected filed, got ${warned.value.kind}`);
		expect(warned.value.warnings).toEqual(["no_releases_seen"]);
		expect(fx.provider.count() - calls_before).toBe(1);
		const mirror = await mirror_of(fx.db, warned.value.task.id);
		expect(mirror?.complete_on).toBe("released");

		await db_insert_release(fx, "v1.0.0");
		const seen = await file_upstream(
			fx.db,
			fx.provider,
			fx.caller.id,
			request_of(fx, { force_new: true, complete_on: "released" }),
			APP_SLUG,
		);
		expect(seen.ok).toBe(true);
		if (!seen.ok) throw seen.error;
		if (seen.value.kind !== "filed") throw new Error(`expected filed, got ${seen.value.kind}`);
		expect(seen.value.warnings).toEqual([]);
	});

	test("filing into a repo with no mapped project files but does not mirror (AD-14)", async () => {
		const fx = await setup();
		await seed_sync(fx.db, { installation_id: fx.installation.installation_id, repo: "acme/orphan" });

		const result = await file_upstream(
			fx.db,
			fx.provider,
			fx.caller.id,
			request_of(fx, { target_repo: "acme/orphan" }),
			APP_SLUG,
		);
		expect(result.ok).toBe(true);
		if (!result.ok) throw result.error;
		if (result.value.kind !== "filed_unlinked") throw new Error(`expected filed_unlinked, got ${result.value.kind}`);
		expect(result.value.task).toBeNull();
		expect(result.value.consumer_task).not.toBeNull();
		expect(fx.provider.count("issue_create")).toBe(1);
		expect(await tasks_in(fx.db, fx.project.id)).toHaveLength(0);
	});

	test("a consumer task owned by another user is rejected with 0 provider calls", async () => {
		const fx = await setup();
		const foreign = await seed_task(fx.db, fx.other.id, { project_id: fx.consumer_project.id });

		const result = await file_upstream(
			fx.db,
			fx.provider,
			fx.caller.id,
			request_of(fx, { consumer: { task_id: foreign.id } }),
			APP_SLUG,
		);
		expect(result.ok).toBe(false);
		if (result.ok) throw result.error;
		expect(result.error.kind).toBe("not_found");
		expect(fx.provider.count()).toBe(0);
	});

	test("a repo consumer resolves through the caller's sync map", async () => {
		const fx = await setup();
		const result = await file_upstream(
			fx.db,
			fx.provider,
			fx.caller.id,
			request_of(fx, { consumer: { repo: "acme/widgets" } }),
			APP_SLUG,
		);
		expect(result.ok).toBe(true);
		if (!result.ok) throw result.error;
		if (result.value.kind !== "filed") throw new Error(`expected filed, got ${result.value.kind}`);
		expect(result.value.consumer_task?.title).toBe("waiting on acme/widgets#1");
		const created = await tasks_in(fx.db, fx.project.id);
		expect(created.some((row) => row.id === result.value.consumer_task?.id)).toBe(true);
	});
});

// ---------------------------------------------------------------------------
// needs_human + complete_on
// ---------------------------------------------------------------------------

describe("file_upstream — needs_human", () => {
	test("needs_human creates a human blocker that blocks the consumer", async () => {
		const fx = await setup();
		const result = await file_upstream(
			fx.db,
			fx.provider,
			fx.caller.id,
			request_of(fx, {
				needs_human: { title: "Decide the API shape", instructions: "Ask the owner which client wins." },
			}),
			APP_SLUG,
		);
		expect(result.ok).toBe(true);
		if (!result.ok) throw result.error;
		if (result.value.kind !== "filed") throw new Error(`expected filed, got ${result.value.kind}`);

		const humans = (await tasks_in(fx.db, fx.consumer_project.id)).filter((row) => row.kind === "human");
		expect(humans).toHaveLength(1);
		expect(humans[0]?.title).toBe("Decide the API shape");
		expect(humans[0]?.description).toBe("Ask the owner which client wins.");
		const links = await blocks_links(fx.db, humans[0]?.id ?? "");
		expect(links.map((link) => link.dst_id)).toContain(result.value.consumer_task?.id);
	});
});

// ---------------------------------------------------------------------------
// cycles + idempotent retry + attach
// ---------------------------------------------------------------------------

describe("file_upstream — cycles, retry, attach", () => {
	test("a cycle returns filed_unlinked and the retry attaches without a second issue", async () => {
		const fx = await setup();
		const seeded = await upsert_mirror(
			fx.db,
			fx.installation.installation_id,
			make_issue({
				repo_id: fx.target_repo_id,
				repo: "acme/widgets",
				number: 3,
				title: "Existing blocker",
				body: "Blocks things",
			}),
			fx.project,
		);
		if (!seeded.ok) throw seeded.error;
		const mirror_task = seeded.value.task;

		const cyclic = await seed_task(fx.db, fx.caller.id, {
			project_id: fx.consumer_project.id,
			title: "Cyclic consumer",
		});
		const cycle_edge = await add_link(fx.db, { src_id: cyclic.id, dst_id: mirror_task.id, kind: "blocks" });
		expect(cycle_edge.ok).toBe(true);

		const base = {
			target_repo: "acme/widgets",
			title: "Upstream work",
			body: "Body",
			attach_to: { repo: "acme/widgets", number: 3 },
		};
		const blocked = await file_upstream(
			fx.db,
			fx.provider,
			fx.caller.id,
			{ ...base, consumer: { task_id: cyclic.id } },
			APP_SLUG,
		);
		expect(blocked.ok).toBe(true);
		if (!blocked.ok) throw blocked.error;
		if (blocked.value.kind !== "filed_unlinked") throw new Error(`expected filed_unlinked, got ${blocked.value.kind}`);
		expect(blocked.value.task?.id).toBe(mirror_task.id);
		expect(fx.provider.count("issue_create")).toBe(0);

		const fresh = await seed_task(fx.db, fx.caller.id, { project_id: fx.consumer_project.id, title: "Fresh consumer" });
		const retry = await file_upstream(
			fx.db,
			fx.provider,
			fx.caller.id,
			{ ...base, consumer: { task_id: fresh.id } },
			APP_SLUG,
		);
		expect(retry.ok).toBe(true);
		if (!retry.ok) throw retry.error;
		if (retry.value.kind !== "attached") throw new Error(`expected attached, got ${retry.value.kind}`);
		expect(retry.value.task.id).toBe(mirror_task.id);
		expect(fx.provider.count("issue_create")).toBe(0);

		const links = await blocks_links(fx.db, mirror_task.id);
		expect(links.map((link) => link.dst_id)).toContain(fresh.id);
	});

	test("a plain retry after filed_unlinked answers duplicates instead of filing again", async () => {
		const fx = await setup();
		const first = await file_upstream(fx.db, fx.provider, fx.caller.id, request_of(fx), APP_SLUG);
		expect(first.ok).toBe(true);
		if (!first.ok) throw first.error;
		if (first.value.kind !== "filed") throw new Error(`expected filed, got ${first.value.kind}`);

		const retry = await file_upstream(fx.db, fx.provider, fx.caller.id, request_of(fx), APP_SLUG);
		expect(retry.ok).toBe(true);
		if (!retry.ok) throw retry.error;
		expect(retry.value.kind).toBe("duplicates");
		expect(fx.provider.count("issue_create")).toBe(1);
	});

	test("attach_to a mirror owned by another user is not found and changes nothing", async () => {
		const fx = await setup();
		const foreign_project = await seed_project(fx.db, fx.other.id, { name: "Foreign" });
		const mirrored = await upsert_mirror(
			fx.db,
			fx.installation.installation_id,
			make_issue({ repo_id: fx.target_repo_id, repo: "acme/widgets", number: 9 }),
			foreign_project,
		);
		if (!mirrored.ok) throw mirrored.error;

		const result = await file_upstream(
			fx.db,
			fx.provider,
			fx.caller.id,
			request_of(fx, { attach_to: { repo: "acme/widgets", number: 9 }, complete_on: "released" }),
			APP_SLUG,
		);
		expect(result.ok).toBe(false);
		if (result.ok) throw new Error("expected not_found");
		expect(result.error.kind).toBe("not_found");
		expect(fx.provider.count()).toBe(0);
		const rows = await fx.db.select().from(task_issue).where(eq(task_issue.repo_id, fx.target_repo_id));
		expect(rows.every((row) => row.complete_on === "closed")).toBe(true);
	});

	test("attach_to an unmirrored issue fetches it and mirrors it with one issue_get", async () => {
		const fx = await setup();
		fx.provider.state.issues.set("acme/widgets", [fake_issue(9, "Upstream ask")]);

		const result = await file_upstream(
			fx.db,
			fx.provider,
			fx.caller.id,
			{
				target_repo: "acme/widgets",
				title: "Upstream ask",
				body: "Body",
				consumer: { project_id: fx.consumer_project.id },
				attach_to: { repo: "acme/widgets", number: 9 },
			},
			APP_SLUG,
		);
		expect(result.ok).toBe(true);
		if (!result.ok) throw result.error;
		if (result.value.kind !== "attached") throw new Error(`expected attached, got ${result.value.kind}`);
		expect(fx.provider.count("issue_get")).toBe(1);
		expect(fx.provider.count("issue_create")).toBe(0);
		expect(result.value.issue).toEqual({ type: "issue", repo: "acme/widgets", number: 9 });

		const rows = await fx.db.select().from(task_issue).where(eq(task_issue.repo_id, fx.target_repo_id));
		expect(rows.map((row) => row.number)).toContain(9);
	});
});

// ---------------------------------------------------------------------------

const db_insert_release = async (fx: Fixture, tag: string): Promise<void> => {
	await fx.db.insert(project_release).values({
		project_id: fx.project.id,
		installation_id: fx.installation.installation_id,
		repo_id: fx.target_repo_id,
		tag,
		published_at: "2026-12-14T00:00:00Z",
	});
};
