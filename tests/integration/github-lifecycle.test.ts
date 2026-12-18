/**
 * devpad-inbox (task 6.7, phase 6) — the lifecycle test matrix: one test per
 * installation lifecycle, run on BOTH integration targets against the shared
 * fake control surface. Every test ends with the AD-22 whole-database
 * tenant-invariant assertion (`tests/shared/github-lifecycle.ts`).
 *
 * Test ORDER is deliberate: install, uninstall, suspend and the H1 regression
 * guard leave the shared database invariant-clean on PRE-phase-6 code too, so
 * they run first; reinstall, transfer, handoff and org-admin loss each leave
 * cross-tenant rows behind on pre-fix code (that is exactly what they prove),
 * so they run last and their invariant findings cannot mask the green tests.
 *
 * Expected red/green (plan, task 6.7): the last four tests FAIL on v2.6.35
 * (audit H2/H3 + re-eval tenancy bugs 1–4); the first four pass.
 */

import { beforeAll, describe, expect, test } from "bun:test";
import { err } from "@f0rbit/corpus";
import { ApiClient } from "@devpad/api";
import {
	InMemoryGitHubAppProvider,
	type GitHubAppError,
	type GitHubAppInstallation,
	type GitHubAppProvider,
} from "@devpad/core/services/github/app-provider";
import { rate_recorder, reconcile_single_repo, reconcile_tick } from "@devpad/core/services/github/reconcile";
import type { Database } from "@devpad/schema/database/types";
import { github_installation, github_repo_sync, project, task, task_issue, user } from "@devpad/schema/database/schema";
import { and, eq } from "drizzle-orm";
import { getGithubAppState, MEDIA_OAUTH_TEST_ENCRYPTION_KEY, TEST_BASE_URL, TEST_USER_ID } from "./setup";
import { setupIntegration } from "../shared/base-integration-test";
import { with_test_db } from "../shared/test-db";
import { controlled_github_app_provider } from "../shared/github-app-fake";
import {
	api_key_for,
	claim_installation,
	ensure_github_user,
	expect_tenant_invariants,
	installation_event,
	issue_payload,
	issues_event,
	post_webhook,
	push_issue,
	rename_github_user,
	repo_ref,
	repository_event,
	seed_installation_state,
	seed_repo_issues,
	session_cookie_for,
	set_org_role,
	state_issue_of,
} from "../shared/github-lifecycle";

const t = setupIntegration();

// ─── fixture ids (unused ranges: installations 930_0xx, repos 81xx, orgs 660_0xx, gh user 910_000_002) ──

const GITHUB_A = 900_000_000; // TEST_USER_ID's github_id (seeded by createTestUser)
const GITHUB_B = 910_000_002;
const USER_B = "user_inbox_life_b";

const INSTALL = {
	install: 930_001,
	uninstall: 930_002,
	reinstall_old: 930_003,
	reinstall_new: 930_004,
	transfer_a: 930_005,
	transfer_b: 930_006,
	handoff_org: 930_007,
	member_org: 930_008,
	suspend: 930_009,
};

const REPO = {
	install: repo_ref(8101, "life-a/r1"),
	uninstall: repo_ref(8102, "life-a/uninstall"),
	reinstall: repo_ref(8103, "life-a/reinstall"),
	transfer_one_a: repo_ref(8104, "life-a/transfer-one"),
	transfer_two_a: repo_ref(8114, "life-a/transfer-two"),
	transfer_three_a: repo_ref(8124, "life-a/transfer-three"),
	transfer_one_b: repo_ref(8104, "life-b/transfer-one"),
	transfer_two_b: repo_ref(8114, "life-b/transfer-two"),
	b_other: repo_ref(8105, "life-b/other"),
	shared: repo_ref(8107, "life-org/shared"),
	o2: repo_ref(8108, "life-org2/o2"),
	suspend: repo_ref(8109, "life-a/suspend"),
};

const PROJECT = {
	install: "project_life_install",
	uninstall: "project_life_uninstall",
	reinstall: "project_life_reinstall",
	transfer_a1: "project_life_transfer_a1",
	transfer_a2: "project_life_transfer_a2",
	transfer_a3: "project_life_transfer_a3",
	transfer_b1: "project_life_transfer_b1",
	transfer_b2: "project_life_transfer_b2",
	handoff_a: "project_life_handoff_a",
	handoff_b: "project_life_handoff_b",
	member: "project_life_member",
	suspend: "project_life_suspend",
	h1: "project_life_h1",
};

const ORG = { life: { id: 660_007, login: "life-org" }, member: { id: 660_008, login: "life-org2" } };
const CODE_A = "life-code-a";
const CODE_B = "life-code-b";
const HUMAN_TASK_ID = "task_life_human";

// ─── shared issue payloads (the SAME object seeds the fake state and rides the webhook) ──

const ISSUE = {
	install_1: issue_payload(REPO.install, 1, { title: "Inbox issue one" }),
	install_2: issue_payload(REPO.install, 2, { title: "Inbox issue two" }),
	uninstall_3: issue_payload(REPO.uninstall, 3, { title: "Uninstall issue three" }),
	reinstall_1: issue_payload(REPO.reinstall, 1, { title: "Reinstall issue one" }),
	transfer_one_7: issue_payload(REPO.transfer_one_a, 7, { title: "Transfer issue seven", body: "transfer body one" }),
	transfer_two_7: issue_payload(REPO.transfer_two_a, 7, {
		title: "Transfer issue seven two",
		body: "transfer body two",
	}),
	transfer_three_9: issue_payload(REPO.transfer_three_a, 9, { title: "Transfer issue nine" }),
	shared_1: issue_payload(REPO.shared, 1, { title: "Shared issue one" }),
	o2_1: issue_payload(REPO.o2, 1, { title: "O2 issue one" }),
	suspend_1: issue_payload(REPO.suspend, 1, { title: "Suspend issue one" }),
};

// ─── provider-state seeding ───────────────────────────────────────

type RepoList = Array<{ id: number; full_name: string; archived: boolean }>;
type InstallationSeedShape = Parameters<typeof seed_installation_state>[1];

const as_repo = (ref: { id: number; full_name: string }): { id: number; full_name: string; archived: boolean } => ({
	id: ref.id,
	full_name: ref.full_name,
	archived: false,
});

const seeded_installations = new Map<number, GitHubAppInstallation>();

const remember_seed = (seed: InstallationSeedShape): InstallationSeedShape => {
	seeded_installations.set(seed.installation.id, seed.installation);
	return seed;
};

const seeded_installation = (installation_id: number): GitHubAppInstallation => {
	const installation = seeded_installations.get(installation_id);
	if (installation === undefined) throw new Error(`installation ${String(installation_id)} was never seeded`);
	return installation;
};

const a_installation = (installation_id: number, repos: RepoList): InstallationSeedShape =>
	remember_seed({
		installation: {
			id: installation_id,
			account: { id: GITHUB_A, login: "gh-a", type: "User" },
			repository_selection: "all",
			permissions: { issues: "write", contents: "read" },
			suspended_at: null,
		},
		repos,
		visible_to: [GITHUB_A],
	});

const b_installation = (installation_id: number, repos: RepoList): InstallationSeedShape =>
	remember_seed({
		installation: {
			id: installation_id,
			account: { id: GITHUB_B, login: "life-b", type: "User" },
			repository_selection: "all",
			permissions: { issues: "write" },
			suspended_at: null,
		},
		repos,
		visible_to: [GITHUB_B],
	});

const org_installation = (
	installation_id: number,
	org: { id: number; login: string },
	repos: RepoList,
	visible_to: number[],
): InstallationSeedShape =>
	remember_seed({
		installation: {
			id: installation_id,
			account: { id: org.id, login: org.login, type: "Organization" },
			repository_selection: "all",
			permissions: { issues: "write" },
			suspended_at: null,
		},
		repos,
		visible_to,
	});

const seed_provider_state = (): void => {
	const state = getGithubAppState();

	ensure_github_user(state, { id: GITHUB_A, login: "gh-a" });
	ensure_github_user(state, { id: GITHUB_B, login: "life-b" });

	seed_installation_state(state, a_installation(INSTALL.install, [as_repo(REPO.install)]));
	seed_installation_state(state, a_installation(INSTALL.uninstall, [as_repo(REPO.uninstall)]));
	seed_installation_state(state, a_installation(INSTALL.reinstall_old, [as_repo(REPO.reinstall)]));
	seed_installation_state(state, a_installation(INSTALL.reinstall_new, [as_repo(REPO.reinstall)]));
	seed_installation_state(
		state,
		a_installation(INSTALL.transfer_a, [
			as_repo(REPO.transfer_one_a),
			as_repo(REPO.transfer_two_a),
			as_repo(REPO.transfer_three_a),
		]),
	);
	seed_installation_state(state, b_installation(INSTALL.transfer_b, [as_repo(REPO.b_other)]));
	seed_installation_state(
		state,
		org_installation(INSTALL.handoff_org, ORG.life, [as_repo(REPO.shared)], [GITHUB_A, GITHUB_B]),
	);
	seed_installation_state(
		state,
		org_installation(INSTALL.member_org, ORG.member, [as_repo(REPO.o2)], [GITHUB_A, GITHUB_B]),
	);
	seed_installation_state(state, a_installation(INSTALL.suspend, [as_repo(REPO.suspend)]));

	state.codes.set(CODE_A, GITHUB_A);
	state.codes.set(CODE_B, GITHUB_B);
	set_org_role(state, ORG.life.login, GITHUB_A, "admin");
	set_org_role(state, ORG.life.login, GITHUB_B, "admin");
	set_org_role(state, ORG.member.login, GITHUB_A, "admin");
	set_org_role(state, ORG.member.login, GITHUB_B, "admin");

	seed_repo_issues(state, REPO.install.full_name, [state_issue_of(ISSUE.install_1), state_issue_of(ISSUE.install_2)]);
	seed_repo_issues(state, REPO.uninstall.full_name, [state_issue_of(ISSUE.uninstall_3)]);
	seed_repo_issues(state, REPO.reinstall.full_name, [state_issue_of(ISSUE.reinstall_1)]);
	seed_repo_issues(state, REPO.transfer_one_a.full_name, [state_issue_of(ISSUE.transfer_one_7)]);
	seed_repo_issues(state, REPO.transfer_two_a.full_name, [state_issue_of(ISSUE.transfer_two_7)]);
	seed_repo_issues(state, REPO.transfer_three_a.full_name, [state_issue_of(ISSUE.transfer_three_9)]);
	seed_repo_issues(state, REPO.b_other.full_name, [
		state_issue_of(issue_payload(REPO.b_other, 1, { title: "B own issue" })),
	]);
	seed_repo_issues(state, REPO.shared.full_name, [state_issue_of(ISSUE.shared_1)]);
	seed_repo_issues(state, REPO.o2.full_name, [state_issue_of(ISSUE.o2_1)]);
	seed_repo_issues(state, REPO.suspend.full_name, [state_issue_of(ISSUE.suspend_1)]);
};

// ─── db fixture seeding ───────────────────────────────────────────

const seed_project_row = async (
	db: Database,
	id: string,
	owner_id: string,
	repo_id: number | null,
	repo_url: string | null,
): Promise<void> => {
	await db.insert(project).values({
		id,
		owner_id,
		project_id: id,
		name: id,
		status: "DEVELOPMENT",
		visibility: "PRIVATE",
		repo_id,
		repo_url,
		github_autoclose: true,
	});
};

// ─── drivers ──────────────────────────────────────────────────────

const post_event = async (event_type: string, payload: unknown) => post_webhook(TEST_BASE_URL, event_type, payload);

const expect_connected = async (outcome: Awaited<ReturnType<typeof claim_installation>>): Promise<void> => {
	expect(outcome.path, `claim redirected to ${outcome.path}`).toBe("/account");
	expect(outcome.query.get("github"), `claim error: ${outcome.query.get("github_error") ?? "none"}`).toBe("connected");
};

const claim_for_a = async (installation_id: number): Promise<ReturnType<typeof claim_installation>> =>
	claim_installation({
		base_url: TEST_BASE_URL,
		encryption_key: MEDIA_OAUTH_TEST_ENCRYPTION_KEY,
		session_cookie: session_a,
		devpad_user_id: TEST_USER_ID,
		code: CODE_A,
		installation_id,
	});

const claim_for_b = async (installation_id: number): Promise<ReturnType<typeof claim_installation>> =>
	claim_installation({
		base_url: TEST_BASE_URL,
		encryption_key: MEDIA_OAUTH_TEST_ENCRYPTION_KEY,
		session_cookie: session_b,
		devpad_user_id: USER_B,
		code: CODE_B,
		installation_id,
	});

let b_client_ref: ApiClient | null = null;
const client_b = (): ApiClient => {
	if (b_client_ref === null) throw new Error("tenant B's client was never initialised");
	return b_client_ref;
};

const mirror_rows = async (
	db: Database,
	repo_id: number,
	number: number,
): Promise<Array<typeof task_issue.$inferSelect>> =>
	db
		.select()
		.from(task_issue)
		.where(and(eq(task_issue.repo_id, repo_id), eq(task_issue.number, number)));

const task_row = async (db: Database, task_id: string): Promise<typeof task.$inferSelect | null> => {
	const rows = await db.select().from(task).where(eq(task.id, task_id));
	return rows.length === 0 ? null : rows[0];
};

const installation_db_row = async (
	db: Database,
	installation_id: number,
): Promise<typeof github_installation.$inferSelect> => {
	const rows = await db
		.select()
		.from(github_installation)
		.where(eq(github_installation.installation_id, installation_id));
	if (rows.length === 0) throw new Error(`installation ${String(installation_id)} row missing`);
	return rows[0];
};

/**
 * Drives one reconcile tick with an in-process provider over the shared fake
 * state — the membership re-check's only target-independent seam. Runs in the
 * test process on both targets (the provider never crosses the network).
 */
const drive_reconcile_tick = async (): Promise<void> => {
	await with_test_db(async (db) => {
		const provider = controlled_github_app_provider(new InMemoryGitHubAppProvider({ state: getGithubAppState() }));
		const tick = await reconcile_tick(db, provider, new Date(), rate_recorder(db));
		if (!tick.ok) throw new Error(JSON.stringify(tick.error));
	});
};

/** Forces the 24h membership cadence to consider an installation due again. */
const expire_membership_check = async (installation_id: number): Promise<void> => {
	await with_test_db(async (db) => {
		await db
			.update(github_installation)
			.set({ membership_checked_at: null })
			.where(eq(github_installation.installation_id, installation_id));
	});
};

/** A provider whose `issues_list` always 404s — the repo has moved away. */
const issues_list_404_provider = (): GitHubAppProvider => {
	const not_found: GitHubAppError = { kind: "not_found", status: 404, message: "Not Found" };
	const base = controlled_github_app_provider(new InMemoryGitHubAppProvider({ state: getGithubAppState() }));
	return { ...base, issues_list: () => Promise.resolve(err(not_found)) };
};

// ─── shared state ─────────────────────────────────────────────────

let session_a = "";
let session_b = "";

describe("devpad-inbox lifecycle matrix (task 6.7)", () => {
	beforeAll(async () => {
		seed_provider_state();
		await with_test_db(async (db) => {
			await db
				.insert(user)
				.values({
					id: USER_B,
					name: "life-b",
					email: "inbox-life-b@test.example",
					github_id: GITHUB_B,
					task_view: "list",
				})
				.onConflictDoNothing();
			await seed_project_row(db, PROJECT.install, TEST_USER_ID, REPO.install.id, null);
			await seed_project_row(db, PROJECT.uninstall, TEST_USER_ID, REPO.uninstall.id, null);
			await seed_project_row(db, PROJECT.reinstall, TEST_USER_ID, REPO.reinstall.id, null);
			await seed_project_row(db, PROJECT.transfer_a1, TEST_USER_ID, REPO.transfer_one_a.id, null);
			await seed_project_row(db, PROJECT.transfer_a2, TEST_USER_ID, REPO.transfer_two_a.id, null);
			await seed_project_row(db, PROJECT.transfer_a3, TEST_USER_ID, REPO.transfer_three_a.id, null);
			await seed_project_row(
				db,
				PROJECT.transfer_b1,
				USER_B,
				null,
				`https://github.com/${REPO.transfer_one_b.full_name}`,
			);
			await seed_project_row(
				db,
				PROJECT.transfer_b2,
				USER_B,
				null,
				`https://github.com/${REPO.transfer_two_b.full_name}`,
			);
			await seed_project_row(db, PROJECT.handoff_a, TEST_USER_ID, null, `https://github.com/${REPO.shared.full_name}`);
			await seed_project_row(db, PROJECT.handoff_b, USER_B, null, null);
			await seed_project_row(db, PROJECT.member, TEST_USER_ID, REPO.o2.id, null);
			await seed_project_row(db, PROJECT.suspend, TEST_USER_ID, REPO.suspend.id, null);
			await seed_project_row(db, PROJECT.h1, TEST_USER_ID, null, null);
			await db.insert(task).values({
				id: HUMAN_TASK_ID,
				owner_id: TEST_USER_ID,
				project_id: PROJECT.h1,
				title: "needs you",
				progress: "UNSTARTED",
				visibility: "PRIVATE",
				priority: "MEDIUM",
				kind: "human",
			});
			session_a = await session_cookie_for(db, TEST_USER_ID);
			session_b = await session_cookie_for(db, USER_B);
			b_client_ref = new ApiClient({ base_url: TEST_BASE_URL, api_key: await api_key_for(db, USER_B) });
		});
	});

	// ── green on pre-phase-6 code (their leftovers stay invariant-clean), run first ──

	test("install: claim → map → backfill mirrors only into the claimant's project", async () => {
		await expect_connected(await claim_for_a(INSTALL.install));

		const opened = await post_event("issues", issues_event("opened", INSTALL.install, REPO.install, ISSUE.install_1));
		expect(opened.outcome).toEqual({ status: "applied", detail: "issues.opened" });

		const sync = await t.client.github.sync(REPO.install.id);
		expect(sync.ok, sync.ok ? "" : JSON.stringify(sync.error)).toBe(true);

		await with_test_db(async (db) => {
			const sync_rows = await db.select().from(github_repo_sync).where(eq(github_repo_sync.repo_id, REPO.install.id));
			expect(sync_rows).toHaveLength(1);
			expect(sync_rows[0].installation_id).toBe(INSTALL.install);
			expect(sync_rows[0].project_id).toBe(PROJECT.install);

			const mirrored = await db.select().from(task_issue).where(eq(task_issue.repo_id, REPO.install.id));
			expect(mirrored.map((row) => row.number).toSorted()).toEqual([1, 2]);
			for (const row of mirrored) {
				const owner_task = await task_row(db, row.task_id);
				expect(owner_task?.owner_id).toBe(TEST_USER_ID);
				expect(owner_task?.project_id).toBe(PROJECT.install);
				expect(owner_task?.created_by).toBe("github");
			}
			await expect_tenant_invariants(db);
		});
	});

	test("uninstall: installation.deleted detaches and unlocks mirrors; reconcile and file-upstream go quiet", async () => {
		await expect_connected(await claim_for_a(INSTALL.uninstall));

		const opened = await post_event(
			"issues",
			issues_event("opened", INSTALL.uninstall, REPO.uninstall, ISSUE.uninstall_3),
		);
		expect(opened.outcome).toEqual({ status: "applied", detail: "issues.opened" });

		const deleted = await post_event(
			"installation",
			installation_event("deleted", seeded_installation(INSTALL.uninstall)),
		);
		expect(deleted.outcome).toEqual({ status: "applied", detail: "installation.deleted" });

		let mirrored_task_id = "";
		await with_test_db(async (db) => {
			const mirrors = await db.select().from(task_issue).where(eq(task_issue.repo_id, REPO.uninstall.id));
			expect(mirrors.length).toBeGreaterThan(0);
			expect(mirrors.every((row) => row.detached_at !== null)).toBe(true);
			mirrored_task_id = mirrors[0].task_id;
			const owner_task = await task_row(db, mirrored_task_id);
			expect(owner_task?.title).toBe("Uninstall issue three");
			expect(owner_task?.deleted).toBe(false);
		});

		// Detached mirrors are ordinary tasks again — the owner can edit them.
		const unlocked = await t.client.tasks.upsert({
			id: mirrored_task_id,
			owner_id: TEST_USER_ID,
			title: "renamed by its owner",
		});
		expect(unlocked.ok, unlocked.ok ? "" : JSON.stringify(unlocked.error)).toBe(true);

		// Reconcile and filing are quiet for an uninstalled repo.
		const file = await t.client.issues.fileUpstream({
			target_repo: REPO.uninstall.full_name,
			title: "should not file",
			body: "",
			consumer: { project_id: PROJECT.uninstall },
		});
		expect(file.ok).toBe(false);
		if (!file.ok) {
			expect(file.error.status_code).toBe(404);
			expect(file.error.code).toBe("repo_not_installed");
		}
		const quiet = await t.client.github.sync(REPO.uninstall.id);
		expect(quiet.ok, "reconcile must skip an uninstalled repo").toBe(false);

		await with_test_db(async (db) => {
			await expect_tenant_invariants(db);
		});
	});

	test("suspend/unsuspend: webhooks ignored and reconcile skips while suspended; nothing detaches; sync resumes", async () => {
		await expect_connected(await claim_for_a(INSTALL.suspend));

		const opened = await post_event("issues", issues_event("opened", INSTALL.suspend, REPO.suspend, ISSUE.suspend_1));
		expect(opened.outcome).toEqual({ status: "applied", detail: "issues.opened" });
		const backfill = await t.client.github.sync(REPO.suspend.id);
		expect(backfill.ok, backfill.ok ? "" : JSON.stringify(backfill.error)).toBe(true);

		const suspended = await post_event(
			"installation",
			installation_event("suspend", seeded_installation(INSTALL.suspend)),
		);
		expect(suspended.outcome).toEqual({ status: "applied", detail: "installation.suspend" });

		const while_suspended_issue = issue_payload(REPO.suspend, 2, { title: "Suspend issue two" });
		push_issue(getGithubAppState(), REPO.suspend.full_name, state_issue_of(while_suspended_issue));
		const ignored = await post_event(
			"issues",
			issues_event("opened", INSTALL.suspend, REPO.suspend, while_suspended_issue),
		);
		expect(ignored.status).toBe(202);
		expect(ignored.outcome).toEqual({ status: "ignored", reason: "installation_suspended" });

		const skipped = await t.client.github.sync(REPO.suspend.id);
		expect(skipped.ok, "reconcile must skip a suspended installation").toBe(false);

		await with_test_db(async (db) => {
			const mirrors = await mirror_rows(db, REPO.suspend.id, 1);
			expect(mirrors).toHaveLength(1);
			expect(mirrors[0].detached_at, "suspension must not detach mirrors").toBeNull();
			const owner_task = await task_row(db, mirrors[0].task_id);
			expect(owner_task?.title).toBe("Suspend issue one");
		});

		const unsuspended = await post_event(
			"installation",
			installation_event("unsuspend", seeded_installation(INSTALL.suspend)),
		);
		expect(unsuspended.outcome).toEqual({ status: "applied", detail: "installation.unsuspend" });

		const resumed_issue = issue_payload(REPO.suspend, 3, { title: "Suspend issue three" });
		push_issue(getGithubAppState(), REPO.suspend.full_name, state_issue_of(resumed_issue));
		const resumed_webhook = await post_event(
			"issues",
			issues_event("opened", INSTALL.suspend, REPO.suspend, resumed_issue),
		);
		expect(resumed_webhook.outcome).toEqual({ status: "applied", detail: "issues.opened" });

		const resumed_sync = await t.client.github.sync(REPO.suspend.id);
		expect(resumed_sync.ok, resumed_sync.ok ? "" : JSON.stringify(resumed_sync.error)).toBe(true);

		await with_test_db(async (db) => {
			const mirrors = await db.select().from(task_issue).where(eq(task_issue.repo_id, REPO.suspend.id));
			expect(mirrors.map((row) => row.number).toSorted()).toEqual([1, 2, 3]);
			expect(
				mirrors.every((row) => row.detached_at === null),
				"unsuspension must not detach anything",
			).toBe(true);
			await expect_tenant_invariants(db);
		});
	});

	test("H1 regression guard: an api-key kind rewrite plus completion of a human task is rejected", async () => {
		const patched = await t.client.tasks.upsert({
			id: HUMAN_TASK_ID,
			owner_id: TEST_USER_ID,
			kind: "task",
			progress: "COMPLETED",
		});
		expect(patched.ok, "the kind rewrite must be rejected").toBe(false);
		if (!patched.ok) expect(patched.error.status_code, JSON.stringify(patched.error)).toBe(403);

		await with_test_db(async (db) => {
			const owner_task = await task_row(db, HUMAN_TASK_ID);
			expect(owner_task?.kind).toBe("human");
			expect(owner_task?.progress).toBe("UNSTARTED");
			await expect_tenant_invariants(db);
		});
	});

	// ── expected RED on v2.6.35 (audit H2/H3, re-eval tenancy bugs 1–4) ──

	test("reinstall: a new installation id rebinds the sync row, re-attaches the old mirror and restores file-upstream", async () => {
		await expect_connected(await claim_for_a(INSTALL.reinstall_old));
		const opened = await post_event(
			"issues",
			issues_event("opened", INSTALL.reinstall_old, REPO.reinstall, ISSUE.reinstall_1),
		);
		expect(opened.outcome).toEqual({ status: "applied", detail: "issues.opened" });

		const old_task_id = await with_test_db(async (db) => {
			const rows = await mirror_rows(db, REPO.reinstall.id, 1);
			expect(rows).toHaveLength(1);
			return rows[0].task_id;
		});

		const deleted = await post_event(
			"installation",
			installation_event("deleted", seeded_installation(INSTALL.reinstall_old)),
		);
		expect(deleted.outcome).toEqual({ status: "applied", detail: "installation.deleted" });

		// The same owner reinstalls: GitHub issues a NEW installation id.
		await expect_connected(await claim_for_a(INSTALL.reinstall_new));
		const reattach = await post_event(
			"issues",
			issues_event(
				"opened",
				INSTALL.reinstall_new,
				REPO.reinstall,
				issue_payload(REPO.reinstall, 1, { title: "Reinstall issue one (edited)" }),
			),
		);
		expect(reattach.outcome).toEqual({ status: "applied", detail: "issues.opened" });

		await with_test_db(async (db) => {
			const rows = await mirror_rows(db, REPO.reinstall.id, 1);
			expect(rows, "a reinstall must never duplicate the mirror row").toHaveLength(1);
			const row = rows[0];
			expect(row.task_id).toBe(old_task_id);
			expect(row.detached_at, "the detached mirror must re-attach to its own task").toBeNull();
			expect(row.installation_id, "the mirror must follow the new installation id").toBe(INSTALL.reinstall_new);
			const owner_task = await task_row(db, old_task_id);
			expect(owner_task?.title, "the re-attached mirror re-locks GitHub-owned fields").toBe(
				"Reinstall issue one (edited)",
			);

			const sync_rows = await db.select().from(github_repo_sync).where(eq(github_repo_sync.repo_id, REPO.reinstall.id));
			expect(sync_rows[0].installation_id, "the sync row must rebind to the new installation").toBe(
				INSTALL.reinstall_new,
			);
			await expect_tenant_invariants(db);
		});

		const file = await t.client.issues.fileUpstream({
			target_repo: REPO.reinstall.full_name,
			title: "fresh upstream work after reinstall",
			body: "",
			force_new: true,
			consumer: { project_id: PROJECT.reinstall },
		});
		expect(file.ok, file.ok ? "" : `filing after reinstall: ${JSON.stringify(file.error)}`).toBe(true);

		await with_test_db(async (db) => {
			await expect_tenant_invariants(db);
		});
	});

	test("repo transfer between tenants converges in both delivery orders, and the reconcile 404 covers a silent transfer", async () => {
		await expect_connected(await claim_for_a(INSTALL.transfer_a));
		await expect_connected(await claim_for_b(INSTALL.transfer_b));

		const opened_one = await post_event(
			"issues",
			issues_event("opened", INSTALL.transfer_a, REPO.transfer_one_a, ISSUE.transfer_one_7),
		);
		expect(opened_one.outcome).toEqual({ status: "applied", detail: "issues.opened" });
		const opened_two = await post_event(
			"issues",
			issues_event("opened", INSTALL.transfer_a, REPO.transfer_two_a, ISSUE.transfer_two_7),
		);
		expect(opened_two.outcome).toEqual({ status: "applied", detail: "issues.opened" });
		const opened_three = await post_event(
			"issues",
			issues_event("opened", INSTALL.transfer_a, REPO.transfer_three_a, ISSUE.transfer_three_9),
		);
		expect(opened_three.outcome).toEqual({ status: "applied", detail: "issues.opened" });

		const a_task_ids = await with_test_db(async (db) => {
			const one = await mirror_rows(db, REPO.transfer_one_a.id, 7);
			const two = await mirror_rows(db, REPO.transfer_two_a.id, 7);
			const three = await mirror_rows(db, REPO.transfer_three_a.id, 9);
			expect(one).toHaveLength(1);
			expect(two).toHaveLength(1);
			expect(three).toHaveLength(1);
			return { one: one[0].task_id, two: two[0].task_id, three: three[0].task_id };
		});

		// Order (a): the lifecycle event arrives first, then B's issue activity.
		await post_event("repository", repository_event("transferred", INSTALL.transfer_b, REPO.transfer_one_b));
		const b_edit_one = await post_event(
			"issues",
			issues_event(
				"edited",
				INSTALL.transfer_b,
				REPO.transfer_one_b,
				issue_payload(REPO.transfer_one_b, 7, {
					title: "Transfer issue seven (now with B)",
					body: "transfer body one",
				}),
			),
		);
		expect(b_edit_one.outcome.status).toBe("applied");

		await with_test_db(async (db) => {
			const rows = await mirror_rows(db, REPO.transfer_one_a.id, 7);
			const a_row = rows.find((row) => row.installation_id === INSTALL.transfer_a);
			const b_row = rows.find((row) => row.installation_id === INSTALL.transfer_b);
			expect(a_row, "A's mirror row must survive as history").toBeDefined();
			expect(a_row?.detached_at, "A's mirror must detach when the repo moves to B").not.toBeNull();
			const a_task = await task_row(db, a_task_ids.one);
			expect(a_task?.title, "A's task title must stay intact through the transfer").toBe("Transfer issue seven");
			expect(b_row, "B must get its own mirror row for the transferred repo").toBeDefined();
			expect(b_row?.detached_at).toBeNull();
			if (b_row !== undefined) {
				const b_task = await task_row(db, b_row.task_id);
				expect(b_task?.owner_id).toBe(USER_B);
				expect(b_task?.project_id).toBe(PROJECT.transfer_b1);
				expect(b_task?.title).toBe("Transfer issue seven (now with B)");
			}
		});

		// Order (b): B's issue activity arrives first, the lifecycle event later.
		const b_edit_two = await post_event(
			"issues",
			issues_event(
				"edited",
				INSTALL.transfer_b,
				REPO.transfer_two_b,
				issue_payload(REPO.transfer_two_b, 7, {
					title: "Transfer issue seven two (now with B)",
					body: "transfer body two",
				}),
			),
		);
		expect(b_edit_two.outcome.status).toBe("applied");
		await post_event("repository", repository_event("transferred", INSTALL.transfer_b, REPO.transfer_two_b));

		await with_test_db(async (db) => {
			const rows = await mirror_rows(db, REPO.transfer_two_a.id, 7);
			const a_row = rows.find((row) => row.installation_id === INSTALL.transfer_a);
			const b_row = rows.find((row) => row.installation_id === INSTALL.transfer_b);
			expect(a_row?.detached_at, "order (b): A's mirror must detach too").not.toBeNull();
			const a_task = await task_row(db, a_task_ids.two);
			expect(a_task?.title, "order (b): A's title must stay intact").toBe("Transfer issue seven two");
			expect(b_row, "order (b): B must get its own mirror").toBeDefined();
			if (b_row !== undefined) {
				const b_task = await task_row(db, b_row.task_id);
				expect(b_task?.owner_id).toBe(USER_B);
				expect(b_task?.project_id).toBe(PROJECT.transfer_b2);
			}
		});

		// No-lifecycle-event path: A's reconcile sees the repo 404 and treats it
		// as removed (the transfer fallback).
		const backfill = await t.client.github.sync(REPO.transfer_three_a.id);
		expect(backfill.ok, backfill.ok ? "" : JSON.stringify(backfill.error)).toBe(true);
		await with_test_db(async (db) => {
			const result = await reconcile_single_repo(db, issues_list_404_provider(), REPO.transfer_three_a.id, new Date());
			expect(result.ok, result.ok ? "" : JSON.stringify(result.error)).toBe(true);

			const sync_rows = await db
				.select()
				.from(github_repo_sync)
				.where(eq(github_repo_sync.repo_id, REPO.transfer_three_a.id));
			expect(sync_rows[0].removed_at, "a 404 listing must mark the repo removed").not.toBeNull();
			const rows = await mirror_rows(db, REPO.transfer_three_a.id, 9);
			expect(rows[0].detached_at, "a 404 listing must detach the repo's mirrors").not.toBeNull();
			const a_task = await task_row(db, a_task_ids.three);
			expect(a_task?.title).toBe("Transfer issue nine");
		});

		await with_test_db(async (db) => {
			await expect_tenant_invariants(db);
		});
	});

	test("A→B handoff of an org installation: no write lands in A's project, and B's filing never sees A's mirrors", async () => {
		await expect_connected(await claim_for_a(INSTALL.handoff_org));

		const opened = await post_event("issues", issues_event("opened", INSTALL.handoff_org, REPO.shared, ISSUE.shared_1));
		expect(opened.outcome).toEqual({ status: "applied", detail: "issues.opened" });
		const backfill = await t.client.github.sync(REPO.shared.id);
		expect(backfill.ok, backfill.ok ? "" : JSON.stringify(backfill.error)).toBe(true);

		// A disconnects on the USER channel (AD-24: destructive installation
		// actions are session-only once 6.4 lands).
		const disconnect = await fetch(`${TEST_BASE_URL}/github/installations/${String(INSTALL.handoff_org)}`, {
			method: "DELETE",
			headers: { cookie: session_a },
		});
		expect(disconnect.status).toBe(200);

		// B (also an org admin) claims the SAME installation id.
		await expect_connected(await claim_for_b(INSTALL.handoff_org));

		// Upstream activity while B holds the claim, then a full reconcile.
		const issue_two = issue_payload(REPO.shared, 2, { title: "Shared issue two", body: "shared upstream bug body" });
		push_issue(getGithubAppState(), REPO.shared.full_name, state_issue_of(issue_two));
		const sync = await client_b().github.sync(REPO.shared.id);
		expect(sync.ok, sync.ok ? "" : JSON.stringify(sync.error)).toBe(true);

		await with_test_db(async (db) => {
			const rows = await db.select().from(task).where(eq(task.project_id, PROJECT.handoff_a));
			expect(rows, "A's project must keep exactly the mirror task it already had").toHaveLength(1);
			expect(rows[0].title, "B's reconcile must not write into A's project").toBe("Shared issue one");
			await expect_tenant_invariants(db);
		});

		// B's file-upstream must not dedupe against A's mirrors.
		const file = await client_b().issues.fileUpstream({
			target_repo: REPO.shared.full_name,
			title: "Shared issue two",
			body: "shared upstream bug body",
			consumer: { project_id: PROJECT.handoff_b },
		});
		expect(file.ok, file.ok ? "" : JSON.stringify(file.error)).toBe(true);
		if (file.ok) {
			expect(file.value.kind, "B's filing must not return A's mirrors as duplicates").not.toBe("duplicates");
		}

		await with_test_db(async (db) => {
			await expect_tenant_invariants(db);
		});
	});

	test("org-admin loss: a rename keeps the claim, a demotion releases it on the next due check, and B can then claim", async () => {
		await expect_connected(await claim_for_a(INSTALL.member_org));

		const opened = await post_event("issues", issues_event("opened", INSTALL.member_org, REPO.o2, ISSUE.o2_1));
		expect(opened.outcome).toEqual({ status: "applied", detail: "issues.opened" });

		// A login rename is NOT a departure — the claim survives the re-check.
		rename_github_user(getGithubAppState(), GITHUB_A, "life-a-renamed");
		await expire_membership_check(INSTALL.member_org);
		await drive_reconcile_tick();
		await with_test_db(async (db) => {
			const row = await installation_db_row(db, INSTALL.member_org);
			expect(row.user_id, "a rename-only change must not unclaim the installation").toBe(TEST_USER_ID);
		});

		// Demotion IS a departure — the next due check releases the claim.
		set_org_role(getGithubAppState(), ORG.member.login, GITHUB_A, "member");
		await expire_membership_check(INSTALL.member_org);
		await drive_reconcile_tick();
		await with_test_db(async (db) => {
			const row = await installation_db_row(db, INSTALL.member_org);
			expect(row.user_id, "a demoted admin must be unclaimed by the membership re-check").toBeNull();
			const mirrors = await mirror_rows(db, REPO.o2.id, 1);
			expect(
				mirrors.every((mirror) => mirror.detached_at !== null),
				"the released claim must detach its mirrors",
			).toBe(true);
			const sync_rows = await db.select().from(github_repo_sync).where(eq(github_repo_sync.repo_id, REPO.o2.id));
			expect(sync_rows[0].project_id, "the released claim must clear the sync mapping").toBeNull();
			await expect_tenant_invariants(db);
		});

		// With the claim released, the other admin can claim.
		await expect_connected(await claim_for_b(INSTALL.member_org));
		await with_test_db(async (db) => {
			const row = await installation_db_row(db, INSTALL.member_org);
			expect(row.user_id).toBe(USER_B);
			await expect_tenant_invariants(db);
		});
	});
});
