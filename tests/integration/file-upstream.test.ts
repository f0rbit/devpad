/**
 * devpad-inbox (task 2.5) — `POST /v1/issues/file-upstream` end to end on
 * BOTH integration targets: bun runs the injected (control-surface-wrapped)
 * in-memory GitHub App provider, workerd runs the real HTTP provider against
 * the `tests/shared/github-app-fake.ts` REST fake — same shared state, same
 * call counts, same failure injection. Covers the AD-14 happy path (file →
 * mirror → blocks edge), the 200 `duplicates` answer, `repo_not_installed`
 * (unknown repo AND another tenant's repo, zero provider calls), project-
 * scoped keys (mismatch/unmapped/out-of-scope → fail-closed 404, AD-24
 * task 6.4), the check principal's GET-only wall, and the provider-failure
 * statuses (502, 429). Fixture ids: repos 78xx, installations 927xxx.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { dev_session_introspector } from "../../packages/worker/src/lib/session-introspector.js";
import type { SessionIntrospectionResult } from "@devpad/schema/contracts";
import type { Database } from "@devpad/schema/database/types";
import {
	api_keys,
	github_installation,
	github_repo_sync,
	project,
	project_release,
	task,
	task_issue,
	task_link,
	user,
} from "@devpad/schema/database/schema";
import { and, eq } from "drizzle-orm";
import { setupIntegration } from "../shared/base-integration-test";
import { getGithubAppState, TEST_BASE_URL, TEST_USER_ID } from "./setup";
import { github_app_call_count, set_github_app_failure } from "../shared/github-app-fake";
import { with_test_db } from "../shared/test-db";

const t = setupIntegration();

// ─── fixtures (78xx / 927xxx — github-mirror uses 71xx–74xx + 920001–5) ──

const INSTALLATION_MINE = 927_001;
const INSTALLATION_FOREIGN = 927_002;
const REPO_TARGET_ID = 7801;
const REPO_TARGET = "fu-owner/upstream-target";
const REPO_UNMAPPED_ID = 7803;
const REPO_UNMAPPED = "fu-owner/unmapped-target";
const REPO_FOREIGN_ID = 7802;
const REPO_FOREIGN = "fu-other/their-repo";

const USER_B = "user_fu_b";

const PROJECT_TARGET = "project_fu_target";
const PROJECT_CONSUMER = "project_fu_consumer";
const PROJECT_SCOPED_KEY = "project_fu_scope";

const CHECK_TOKEN = "file-upstream-check-tok";

const seed_provider_state = (): void => {
	const state = getGithubAppState();
	state.installations.set(INSTALLATION_MINE, {
		id: INSTALLATION_MINE,
		account: { id: 827_001, login: "fu-owner", type: "User" },
		repository_selection: "all",
		permissions: { issues: "write", contents: "read" },
		suspended_at: null,
	});
	state.installations.set(INSTALLATION_FOREIGN, {
		id: INSTALLATION_FOREIGN,
		account: { id: 827_002, login: "fu-other", type: "User" },
		repository_selection: "all",
		permissions: { issues: "write" },
		suspended_at: null,
	});
	state.repos.set(INSTALLATION_MINE, [
		{ id: REPO_TARGET_ID, full_name: REPO_TARGET, archived: false },
		{ id: REPO_UNMAPPED_ID, full_name: REPO_UNMAPPED, archived: false },
	]);
	state.repos.set(INSTALLATION_FOREIGN, [{ id: REPO_FOREIGN_ID, full_name: REPO_FOREIGN, archived: false }]);
};

const seed_db_fixtures = async (db: Database): Promise<void> => {
	await db
		.insert(user)
		.values({
			id: USER_B,
			name: "fu-user-b",
			email: "fu-b@test.example",
			github_id: 827_900,
			task_view: "list",
		})
		.onConflictDoNothing();

	await db.insert(project).values([
		{
			id: PROJECT_TARGET,
			owner_id: TEST_USER_ID,
			project_id: PROJECT_TARGET,
			name: PROJECT_TARGET,
			status: "DEVELOPMENT",
			visibility: "PRIVATE",
		},
		{
			id: PROJECT_CONSUMER,
			owner_id: TEST_USER_ID,
			project_id: PROJECT_CONSUMER,
			name: PROJECT_CONSUMER,
			status: "DEVELOPMENT",
			visibility: "PRIVATE",
		},
		{
			id: PROJECT_SCOPED_KEY,
			owner_id: TEST_USER_ID,
			project_id: PROJECT_SCOPED_KEY,
			name: PROJECT_SCOPED_KEY,
			status: "DEVELOPMENT",
			visibility: "PRIVATE",
		},
	]);

	await db.insert(github_installation).values([
		{
			installation_id: INSTALLATION_MINE,
			user_id: TEST_USER_ID,
			account_id: 827_001,
			account_login: "fu-owner",
			account_type: "User",
			repository_selection: "all",
			permissions: { issues: "write", contents: "read" },
			claimed_at: new Date().toISOString(),
		},
		{
			installation_id: INSTALLATION_FOREIGN,
			user_id: USER_B,
			account_id: 827_002,
			account_login: "fu-other",
			account_type: "User",
			repository_selection: "all",
			permissions: { issues: "write" },
			claimed_at: new Date().toISOString(),
		},
	]);

	await db.insert(github_repo_sync).values([
		{
			repo_id: REPO_TARGET_ID,
			installation_id: INSTALLATION_MINE,
			repo: REPO_TARGET,
			project_id: PROJECT_TARGET,
		},
		{
			repo_id: REPO_UNMAPPED_ID,
			installation_id: INSTALLATION_MINE,
			repo: REPO_UNMAPPED,
			project_id: null,
		},
		{
			repo_id: REPO_FOREIGN_ID,
			installation_id: INSTALLATION_FOREIGN,
			repo: REPO_FOREIGN,
			project_id: null,
		},
	]);
};

// ─── request helpers ─────────────────────────────────────────────

let api_key_a = "";

const api_key_for = async (user_id: string, project_id?: string): Promise<string> =>
	with_test_db(async (db) => {
		const value = `devpad_${crypto.randomUUID()}`;
		const hash_buffer = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
		const key_hash = Array.from(new Uint8Array(hash_buffer))
			.map((byte) => byte.toString(16).padStart(2, "0"))
			.join("");
		await db
			.insert(api_keys)
			.values({ user_id, key_hash, scope: "devpad", ...(project_id !== undefined ? { project_id } : {}) });
		return value;
	});

const post_upstream = async (
	body: unknown,
	headers: Record<string, string> = {},
): Promise<{ status: number; json: unknown }> => {
	const response = await fetch(`${TEST_BASE_URL}/issues/file-upstream`, {
		method: "POST",
		headers: { "content-type": "application/json", ...headers },
		body: JSON.stringify(body),
	});
	const text = await response.text();
	if (text === "") return { status: response.status, json: null };
	const raw: unknown = JSON.parse(text);
	return { status: response.status, json: raw };
};

const bearer = (key: string): Record<string, string> => ({ authorization: `Bearer ${key}` });

const base_request = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
	target_repo: REPO_TARGET,
	title: "Fix the frobnicator",
	body: "It frobnicates too hard",
	consumer: { project_id: PROJECT_CONSUMER },
	...overrides,
});

const issue_creates_delta = async (run: () => Promise<unknown>): Promise<number> => {
	const before = github_app_call_count("issue_create");
	await run();
	return github_app_call_count("issue_create") - before;
};

const mirror_of = async (db: Database, repo_id: number, number: number) => {
	const rows = await db
		.select()
		.from(task_issue)
		.where(and(eq(task_issue.repo_id, repo_id), eq(task_issue.number, number)));
	expect(rows.length).toBe(1);
	return rows[0];
};

describe("devpad-inbox file-upstream (task 2.5)", () => {
	let seeded_check_project = false;

	beforeAll(async () => {
		// Defensive: never inherit a leaked failure spec from another file/run.
		set_github_app_failure(undefined);
		seed_provider_state();
		await with_test_db(async (db) => {
			await seed_db_fixtures(db);
			const existing = await db
				.select({ id: project.id })
				.from(project)
				.where(and(eq(project.project_id, "devpad"), eq(project.deleted, false)));
			if (existing.length === 0) {
				await db.insert(project).values({
					id: "project_fu_check_allowlist",
					owner_id: TEST_USER_ID,
					project_id: "devpad",
					name: "devpad",
					status: "DEVELOPMENT",
					visibility: "PRIVATE",
				});
				seeded_check_project = true;
			}
		});
		api_key_a = await api_key_for(TEST_USER_ID);
		dev_session_introspector().register(CHECK_TOKEN, {
			active: true,
			sub: "check-ci",
			scope: ["check:read"],
			package_ids: [],
			trust_policy_id: "trust_fu_test",
			expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
		} satisfies SessionIntrospectionResult);
	});

	afterAll(async () => {
		if (!seeded_check_project) return;
		await with_test_db(async (db) => {
			await db.delete(project).where(eq(project.id, "project_fu_check_allowlist"));
		});
	});

	test("the check principal never reaches it (POST is outside the GET-only allowlist)", async () => {
		const { status, json } = await post_upstream(base_request(), { authorization: `Session ${CHECK_TOKEN}` });
		expect(status).toBe(403);
		expect((json as { error?: string }).error).toBe("check_principal_read_only");
	});

	/* ─── authorization paths (negative first) ─── */

	test("an unauthenticated request is a 401", async () => {
		const { status } = await post_upstream(base_request());
		expect(status).toBe(401);
	});

	test("an invalid API key is a 401", async () => {
		const { status } = await post_upstream(base_request(), bearer("devpad_not_a_real_key"));
		expect(status).toBe(401);
	});

	test("a project-scoped key whose consumer project is outside its scope is a 404", async () => {
		const scoped_key = await api_key_for(TEST_USER_ID, PROJECT_TARGET);
		const delta = await issue_creates_delta(async () => {
			const { status, json } = await post_upstream(base_request(), bearer(scoped_key));
			expect(status).toBe(404);
			expect(json).toBeNull();
		});
		expect(delta).toBe(0);
	});

	/* ─── the AD-14 happy path ─── */

	let filed_number = 0;
	let mirror_task_id = "";
	let consumer_task_id = "";

	test("files the issue, mirrors it and blocks the consumer", async () => {
		const result = await t.client.issues.fileUpstream({
			target_repo: REPO_TARGET,
			title: "Fix the frobnicator",
			body: "It frobnicates too hard",
			consumer: { project_id: PROJECT_CONSUMER },
		});
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		const filed = result.value;
		expect(filed.kind).toBe("filed");
		if (filed.kind !== "filed") return;
		expect(filed.issue.repo).toBe(REPO_TARGET);
		expect(filed.issue_url).toContain(`${REPO_TARGET}/issues/`);
		expect(filed.warnings).toEqual([]);
		filed_number = filed.issue.number;
		mirror_task_id = filed.task.id;
		consumer_task_id = filed.consumer_task?.id ?? "";

		await with_test_db(async (db) => {
			const mirror = await mirror_of(db, REPO_TARGET_ID, filed_number);
			expect(mirror.task_id).toBe(mirror_task_id);
			expect(mirror.detached_at).toBeNull();

			const mirror_task = await db.select().from(task).where(eq(task.id, mirror_task_id));
			expect(mirror_task[0]?.project_id).toBe(PROJECT_TARGET);
			expect(mirror_task[0]?.title).toBe("Fix the frobnicator");

			const consumer_task = await db.select().from(task).where(eq(task.id, consumer_task_id));
			expect(consumer_task[0]?.project_id).toBe(PROJECT_CONSUMER);
			expect(consumer_task[0]?.title).toBe(`waiting on ${REPO_TARGET}#${String(filed_number)}`);

			// blocks direction: upstream → consumer.
			const links = await db
				.select()
				.from(task_link)
				.where(and(eq(task_link.src_id, mirror_task_id), eq(task_link.dst_id, consumer_task_id)));
			expect(links[0]?.kind).toBe("blocks");
		});
	});

	test("the blocked consumer task drops out of the ready list", async () => {
		const result = await t.client.tasks.ready({ project_id: PROJECT_CONSUMER });
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.items.some((item) => item.id === consumer_task_id)).toBe(false);
	});

	test("a similar title dedupes to a 200 duplicates answer with zero issue_create calls", async () => {
		const delta = await issue_creates_delta(async () => {
			const result = await t.client.issues.fileUpstream({
				target_repo: REPO_TARGET,
				title: "Fix the frobnicator",
				body: "It frobnicates too hard, also",
				consumer: { project_id: PROJECT_CONSUMER },
			});
			expect(result.ok).toBe(true);
			if (!result.ok) return;
			expect(result.value.kind).toBe("duplicates");
			if (result.value.kind !== "duplicates") return;
			expect(result.value.candidates.length).toBeGreaterThan(0);
			expect(result.value.candidates.some((candidate) => candidate.task_id === mirror_task_id)).toBe(true);
		});
		expect(delta).toBe(0);
	});

	test("force_new files anyway", async () => {
		const result = await t.client.issues.fileUpstream({
			target_repo: REPO_TARGET,
			title: "Fix the frobnicator",
			body: "It frobnicates too hard",
			consumer: { project_id: PROJECT_CONSUMER },
			force_new: true,
		});
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.kind).toBe("filed");
	});

	test("attach_to files nothing and blocks the consumer on the existing mirror", async () => {
		const delta = await issue_creates_delta(async () => {
			const result = await t.client.issues.fileUpstream({
				target_repo: REPO_TARGET,
				title: "ignored",
				body: "",
				consumer: { project_id: PROJECT_CONSUMER },
				attach_to: { repo: REPO_TARGET, number: filed_number },
			});
			expect(result.ok).toBe(true);
			if (!result.ok) return;
			expect(result.value.kind).toBe("attached");
			if (result.value.kind !== "attached") return;
			expect(result.value.issue.number).toBe(filed_number);
			expect(result.value.task.id).toBe(mirror_task_id);
		});
		expect(delta).toBe(0);
	});

	test("complete_on released warns no_releases_seen while the project has none", async () => {
		const result = await t.client.issues.fileUpstream({
			target_repo: REPO_TARGET,
			title: "Add frobnicator support for released modes",
			body: "Needs a release gate",
			consumer: { project_id: PROJECT_CONSUMER },
			complete_on: "released",
		});
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		const filed = result.value;
		expect(filed.kind).toBe("filed");
		if (filed.kind !== "filed") return;
		expect(filed.warnings).toEqual(["no_releases_seen"]);
	});

	test("a release row suppresses the warning (computed locally, zero GitHub calls)", async () => {
		await with_test_db(async (db) => {
			await db.insert(project_release).values({
				project_id: PROJECT_TARGET,
				installation_id: INSTALLATION_MINE,
				repo_id: REPO_TARGET_ID,
				tag: "v1.0.0",
				published_at: new Date().toISOString(),
			});
		});
		const delta = await issue_creates_delta(async () => {
			// The next filing dedupes into the 200 answer — the warning path is
			// unreachable there (duplicates carries no warnings), so force_new.
			const result = await t.client.issues.fileUpstream({
				target_repo: REPO_TARGET,
				title: "Wire the widget encoder for release gates",
				body: "Distinct body",
				consumer: { project_id: PROJECT_CONSUMER },
				complete_on: "released",
			});
			expect(result.ok).toBe(true);
			if (!result.ok) return;
			const filed = result.value;
			expect(filed.kind).toBe("filed");
			if (filed.kind !== "filed") return;
			expect(filed.warnings).toEqual([]);
		});
		expect(delta).toBe(1);
	});

	/* ─── repo_not_installed ─── */

	test("an uninstalled target repo is a 404 with the App install URL", async () => {
		const delta = await issue_creates_delta(async () => {
			const { status, json } = await post_upstream(
				base_request({ target_repo: "fu-owner/never-installed" }),
				bearer(api_key_a),
			);
			expect(status).toBe(404);
			const body = json as { error?: string; repo?: string; install_url?: string };
			expect(body.error).toBe("repo_not_installed");
			expect(body.repo).toBe("fu-owner/never-installed");
			expect(body.install_url).toMatch(/^https:\/\/github\.com\/apps\/[^/]+\/installations\/new$/);
		});
		expect(delta).toBe(0);
	});

	test("another tenant's installed repo is repo_not_installed too (no cross-tenant filing)", async () => {
		const delta = await issue_creates_delta(async () => {
			const { status, json } = await post_upstream(base_request({ target_repo: REPO_FOREIGN }), bearer(api_key_a));
			expect(status).toBe(404);
			const body = json as { error?: string; repo?: string };
			expect(body.error).toBe("repo_not_installed");
			expect(body.repo).toBe(REPO_FOREIGN);
		});
		expect(delta).toBe(0);
	});

	/* ─── project-scoped keys (happy path) ─── */

	test("a project-scoped key whose consumer matches but whose target maps to another project is a 404", async () => {
		const scoped_key = await api_key_for(TEST_USER_ID, PROJECT_CONSUMER);
		const delta = await issue_creates_delta(async () => {
			const { status, json } = await post_upstream(
				base_request({ title: "Scoped key must not file into another project" }),
				bearer(scoped_key),
			);
			expect(status).toBe(404);
			expect(json).toBeNull();
		});
		expect(delta).toBe(0);
	});

	test("a project-scoped key whose consumer matches but whose target is UNMAPPED is a 404", async () => {
		// AD-24 (task 6.4): a project-scoped key files only into repos mapped
		// inside its own project — the mirror would land there — so an
		// unmapped target is fail-closed 404, never a filing.
		const scoped_key = await api_key_for(TEST_USER_ID, PROJECT_CONSUMER);
		const delta = await issue_creates_delta(async () => {
			const { status, json } = await post_upstream(
				base_request({
					target_repo: REPO_UNMAPPED,
					title: "Scoped key must not file into an unmapped repo",
				}),
				bearer(scoped_key),
			);
			expect(status).toBe(404);
			expect(json).toBeNull();
		});
		expect(delta).toBe(0);
	});

	/* ─── validation + resolution errors ─── */

	test("a body without a title is a 400", async () => {
		const { status } = await post_upstream(
			{ target_repo: REPO_TARGET, body: "x", consumer: { project_id: PROJECT_CONSUMER } },
			bearer(api_key_a),
		);
		expect(status).toBe(400);
	});

	test("an unknown consumer task is a 404", async () => {
		// A distinctive title so the local dedupe (which runs before consumer
		// resolution) finds nothing and the consumer error surfaces.
		const { status } = await post_upstream(
			base_request({ title: "Upstream fix for the missing consumer", consumer: { task_id: "task_fu_missing" } }),
			bearer(api_key_a),
		);
		expect(status).toBe(404);
	});

	test("a foreign user's consumer project is a 404", async () => {
		await with_test_db(async (db) => {
			await db.insert(project).values({
				id: "project_fu_foreign",
				owner_id: USER_B,
				project_id: "project_fu_foreign",
				name: "project_fu_foreign",
				status: "DEVELOPMENT",
				visibility: "PRIVATE",
			});
		});
		const { status } = await post_upstream(
			base_request({
				title: "Upstream fix blocking a foreign project",
				consumer: { project_id: "project_fu_foreign" },
			}),
			bearer(api_key_a),
		);
		expect(status).toBe(404);
	});

	/* ─── provider states ─── */

	test("a provider failure is a 502 upstream_error", async () => {
		set_github_app_failure({ status: 500, message: "upstream exploded" });
		try {
			const { status, json } = await post_upstream(
				base_request({ title: "Fails at the provider", force_new: true }),
				bearer(api_key_a),
			);
			expect(status).toBe(502);
			expect((json as { error?: string }).error).toBe("upstream_error");
		} finally {
			set_github_app_failure(undefined);
		}
	});

	test("a provider rate limit is a 429 carrying retry_after", async () => {
		set_github_app_failure({ status: 429, message: "secondary rate limit", retry_after: "30" });
		try {
			const { status, json } = await post_upstream(
				base_request({ title: "Rate limited at the provider", force_new: true }),
				bearer(api_key_a),
			);
			expect(status).toBe(429);
			const body = json as { error?: string; retry_after?: number };
			expect(body.error).toBe("rate_limited");
			expect(body.retry_after).toBe(30);
		} finally {
			set_github_app_failure(undefined);
		}
	});
});
