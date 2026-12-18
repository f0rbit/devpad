/**
 * devpad-inbox (task 6.4, AD-24) — the API-key scope matrix over the
 * `/github/*`, `/inbox/*` and `/issues/file-upstream` routes: keys scoped
 * `all`/`devpad` pass, `blog`/`media`/`pulse` keys are 403
 * `insufficient_scope`, project-scoped keys are 403 on account-level
 * `/github/*` (but pass the inbox/file-upstream owner-scoped filters, with
 * an unmapped or out-of-scope file-upstream target being a 404), disconnect
 * is session-only (any key → 403 `session_required`), sessions are
 * unaffected, and every route is 401 unauthenticated. The check principal
 * stays excluded: non-GETs die in its own middleware, the personal GETs are
 * not on its allowlist. Fixture ids: repos 79xx, installations 928xxx,
 * projects `project_ks_*` (github-mirror 71xx–74xx/920xxx, installations
 * 925xxx/927xxx and repos 76xx/78xx belong to other files).
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { dev_session_introspector } from "../../packages/worker/src/lib/session-introspector.js";
import type { SessionIntrospectionResult } from "@devpad/schema/contracts";
import type { Database } from "@devpad/schema/database/types";
import { api_keys, github_installation, github_repo_sync, project } from "@devpad/schema/database/schema";
import { and, eq } from "drizzle-orm";
import { setupIntegration } from "../shared/base-integration-test";
import { TEST_BASE_URL, TEST_USER_ID } from "./setup";
import { createUserSessionCookie } from "../shared/test-utils";
import { with_test_db } from "../shared/test-db";

setupIntegration();

// ─── fixtures ─────────────────────────────────────────────────────

const INSTALLATION_MINE = 928_301;
const INSTALLATION_DISCONNECTABLE = 928_302;
const REPO_MAPPED_ID = 7901;
const REPO_MAPPED = "ks-owner/mapped-elsewhere";
const REPO_UNMAPPED_ID = 7902;
const REPO_UNMAPPED = "ks-owner/unmapped";

const PROJECT_SCOPED = "project_ks_scoped";
const PROJECT_OTHER = "project_ks_other";

const NARROW_SCOPES = ["blog", "media", "pulse"] as const;
const ALL_SCOPES = ["devpad", "blog", "media", "pulse", "all"] as const;

const CHECK_TOKEN = "key-scope-check-tok";

type KeySpec = { scope: string; project_id?: string };

const seed_db_fixtures = async (db: Database): Promise<void> => {
	await db.insert(project).values([
		{
			id: PROJECT_SCOPED,
			owner_id: TEST_USER_ID,
			project_id: PROJECT_SCOPED,
			name: PROJECT_SCOPED,
			status: "DEVELOPMENT",
			visibility: "PRIVATE",
		},
		{
			id: PROJECT_OTHER,
			owner_id: TEST_USER_ID,
			project_id: PROJECT_OTHER,
			name: PROJECT_OTHER,
			status: "DEVELOPMENT",
			visibility: "PRIVATE",
		},
	]);

	await db.insert(github_installation).values([
		{
			installation_id: INSTALLATION_MINE,
			user_id: TEST_USER_ID,
			account_id: 828_001,
			account_login: "ks-owner",
			account_type: "User",
			repository_selection: "all",
			permissions: { issues: "write", contents: "read" },
			claimed_at: new Date().toISOString(),
		},
		{
			installation_id: INSTALLATION_DISCONNECTABLE,
			user_id: TEST_USER_ID,
			account_id: 828_002,
			account_login: "ks-owner-two",
			account_type: "User",
			repository_selection: "all",
			permissions: { issues: "write" },
			claimed_at: new Date().toISOString(),
		},
	]);

	await db.insert(github_repo_sync).values([
		{
			repo_id: REPO_MAPPED_ID,
			installation_id: INSTALLATION_MINE,
			repo: REPO_MAPPED,
			project_id: PROJECT_OTHER,
		},
		{
			repo_id: REPO_UNMAPPED_ID,
			installation_id: INSTALLATION_MINE,
			repo: REPO_UNMAPPED,
			project_id: null,
		},
	]);
};

// ─── credentials ──────────────────────────────────────────────────

let session_cookie = "";
const keys_for_scope = new Map<string, string>();

const api_key_for = async (spec: KeySpec): Promise<string> =>
	with_test_db(async (db) => {
		const value = `devpad_${crypto.randomUUID()}`;
		const hash_buffer = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
		const key_hash = Array.from(new Uint8Array(hash_buffer))
			.map((byte) => byte.toString(16).padStart(2, "0"))
			.join("");
		await db.insert(api_keys).values({
			user_id: TEST_USER_ID,
			key_hash,
			scope: spec.scope,
			...(spec.project_id !== undefined ? { project_id: spec.project_id } : {}),
		});
		return value;
	});

const bearer = (key: string): Record<string, string> => ({ authorization: `Bearer ${key}` });
const cookie_header = (): Record<string, string> => ({ cookie: session_cookie });

// ─── request helpers ──────────────────────────────────────────────

type Probe = { status: number; json: unknown };

const request_json = async (
	method: string,
	path: string,
	init: { headers?: Record<string, string>; body?: unknown } = {},
): Promise<Probe> => {
	const response = await fetch(`${TEST_BASE_URL}${path}`, {
		method,
		headers: {
			...(init.body !== undefined ? { "content-type": "application/json" } : {}),
			...init.headers,
		},
		body: init.body === undefined ? undefined : JSON.stringify(init.body),
	});
	const text = await response.text();
	if (text === "") return { status: response.status, json: null };
	const raw: unknown = JSON.parse(text);
	return { status: response.status, json: raw };
};

const error_of = (probe: Probe): string => (probe.json as { error?: string } | null)?.error ?? "";

/**
 * Every narrow scope answers 403 `insufficient_scope` — the AD-24 wire
 * code the CLI maps to "create a devpad-scoped key in /account".
 */
const expect_insufficient_scope = async (
	scopes: readonly string[],
	run: (key: string) => Promise<Probe>,
): Promise<void> => {
	for (const scope of scopes) {
		const key = keys_for_scope.get(scope) ?? "";
		const probe = await run(key);
		expect(probe.status).toBe(403);
		expect(error_of(probe)).toBe("insufficient_scope");
	}
};

describe("devpad-inbox key scope matrix (task 6.4, AD-24)", () => {
	let seeded_check_project = false;

	beforeAll(async () => {
		await with_test_db(async (db) => {
			await seed_db_fixtures(db);
			for (const scope of ALL_SCOPES) {
				keys_for_scope.set(scope, await api_key_for({ scope }));
			}
			keys_for_scope.set("project-scoped", await api_key_for({ scope: "devpad", project_id: PROJECT_SCOPED }));
			// The check principal's dev/test allowlist is the project NAMED
			// `devpad` — seed it defensively (other files in a full run may
			// already have), and clean up only what we inserted.
			const existing = await db
				.select({ id: project.id })
				.from(project)
				.where(and(eq(project.project_id, "devpad"), eq(project.deleted, false)));
			if (existing.length === 0) {
				await db.insert(project).values({
					id: "project_ks_check_allowlist",
					owner_id: TEST_USER_ID,
					project_id: "devpad",
					name: "devpad",
					status: "DEVELOPMENT",
					visibility: "PRIVATE",
				});
				seeded_check_project = true;
			}
		});
		session_cookie = await createUserSessionCookie();
		dev_session_introspector().register(CHECK_TOKEN, {
			active: true,
			sub: "check-ci",
			scope: ["check:read"],
			package_ids: [],
			trust_policy_id: "trust_ks_test",
			expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
		} satisfies SessionIntrospectionResult);
	});

	afterAll(async () => {
		if (!seeded_check_project) return;
		await with_test_db(async (db) => {
			await db.delete(project).where(eq(project.id, "project_ks_check_allowlist"));
		});
	});

	/* ─── GET /github/installations ─── */

	test("unauthenticated is a 401", async () => {
		const probe = await request_json("GET", "/github/installations");
		expect(probe.status).toBe(401);
	});

	test("narrow-scoped keys are 403 insufficient_scope", async () => {
		await expect_insufficient_scope(NARROW_SCOPES, (key) =>
			request_json("GET", "/github/installations", { headers: bearer(key) }),
		);
	});

	test("a project-scoped key is 403 (account-level data)", async () => {
		const probe = await request_json("GET", "/github/installations", {
			headers: bearer(keys_for_scope.get("project-scoped") ?? ""),
		});
		expect(probe.status).toBe(403);
		expect(error_of(probe)).toBe("insufficient_scope");
	});

	test("devpad and all keys see the caller's claimed installation", async () => {
		for (const scope of ["devpad", "all"] as const) {
			const probe = await request_json("GET", "/github/installations", {
				headers: bearer(keys_for_scope.get(scope) ?? ""),
			});
			expect(probe.status).toBe(200);
			const rows = probe.json as { installation_id: number }[];
			expect(rows.some((row) => row.installation_id === INSTALLATION_MINE)).toBe(true);
		}
	});

	test("a browser session is unaffected", async () => {
		const probe = await request_json("GET", "/github/installations", { headers: cookie_header() });
		expect(probe.status).toBe(200);
		const rows = probe.json as { installation_id: number }[];
		expect(rows.some((row) => row.installation_id === INSTALLATION_MINE)).toBe(true);
	});

	/* ─── GET /github/installations/:id/repos ─── */

	test("unauthenticated is a 401", async () => {
		const probe = await request_json("GET", `/github/installations/${String(INSTALLATION_MINE)}/repos`);
		expect(probe.status).toBe(401);
	});

	test("narrow-scoped and project-scoped keys are 403", async () => {
		await expect_insufficient_scope([...NARROW_SCOPES, "project-scoped"], (key) =>
			request_json("GET", `/github/installations/${String(INSTALLATION_MINE)}/repos`, { headers: bearer(key) }),
		);
	});

	test("devpad and all keys list the installation's repos; a session too", async () => {
		for (const headers of [
			bearer(keys_for_scope.get("devpad") ?? ""),
			bearer(keys_for_scope.get("all") ?? ""),
			cookie_header(),
		]) {
			const probe = await request_json("GET", `/github/installations/${String(INSTALLATION_MINE)}/repos`, {
				headers,
			});
			expect(probe.status).toBe(200);
			const rows = probe.json as { repo_id: number }[];
			expect(rows.map((row) => row.repo_id).toSorted()).toEqual([REPO_MAPPED_ID, REPO_UNMAPPED_ID].toSorted());
		}
	});

	/* ─── POST /github/repos/:repo_id/sync ─── */

	test("unauthenticated is a 401", async () => {
		const probe = await request_json("POST", `/github/repos/${String(REPO_MAPPED_ID)}/sync`);
		expect(probe.status).toBe(401);
	});

	test("narrow-scoped and project-scoped keys are 403", async () => {
		await expect_insufficient_scope([...NARROW_SCOPES, "project-scoped"], (key) =>
			request_json("POST", `/github/repos/${String(REPO_MAPPED_ID)}/sync`, { headers: bearer(key) }),
		);
	});

	test("devpad, all keys and a session reach the handler (unknown repo → 404, not 403)", async () => {
		for (const headers of [
			bearer(keys_for_scope.get("devpad") ?? ""),
			bearer(keys_for_scope.get("all") ?? ""),
			cookie_header(),
		]) {
			const probe = await request_json("POST", "/github/repos/999999/sync", { headers });
			expect(probe.status).toBe(404);
			expect(error_of(probe)).toBe("not_found");
		}
	});

	/* ─── DELETE /github/installations/:id (disconnect, session-only) ─── */

	test("unauthenticated is a 401", async () => {
		const probe = await request_json("DELETE", `/github/installations/${String(INSTALLATION_MINE)}`);
		expect(probe.status).toBe(401);
	});

	test("ANY API key — all, devpad or project-scoped — is 403 session_required", async () => {
		for (const scope of [...ALL_SCOPES, "project-scoped"]) {
			const probe = await request_json("DELETE", `/github/installations/${String(INSTALLATION_MINE)}`, {
				headers: bearer(keys_for_scope.get(scope) ?? ""),
			});
			expect(probe.status).toBe(403);
			expect(error_of(probe)).toBe("session_required");
		}
	});

	test("the check principal is denied before routing (destructive non-GET)", async () => {
		const probe = await request_json("DELETE", `/github/installations/${String(INSTALLATION_MINE)}`, {
			headers: { authorization: `Session ${CHECK_TOKEN}` },
		});
		expect(probe.status).toBe(403);
		expect(error_of(probe)).toBe("check_principal_read_only");
	});

	test("a session disconnects: 200, unclaimed and detached", async () => {
		const probe = await request_json("DELETE", `/github/installations/${String(INSTALLATION_DISCONNECTABLE)}`, {
			headers: cookie_header(),
		});
		expect(probe.status).toBe(200);
		const body = probe.json as { unclaimed?: boolean; detached?: number; uninstall_url?: string };
		expect(body.unclaimed).toBe(true);
		expect(body.detached).toBe(0);
		expect(body.uninstall_url).toBe(`https://github.com/settings/installations/${String(INSTALLATION_DISCONNECTABLE)}`);
		await with_test_db(async (db) => {
			const rows = await db
				.select()
				.from(github_installation)
				.where(eq(github_installation.installation_id, INSTALLATION_DISCONNECTABLE));
			expect(rows[0]?.user_id).toBeNull();
			expect(rows[0]?.claimed_at).toBeNull();
		});
	});

	/* ─── inbox routes ─── */

	for (const route of [
		{ method: "GET", path: "/inbox" },
		{ method: "GET", path: "/inbox/digest" },
	]) {
		test(`${route.method} ${route.path}: unauthenticated is a 401`, async () => {
			const probe = await request_json(route.method, route.path);
			expect(probe.status).toBe(401);
		});

		test(`${route.method} ${route.path}: narrow-scoped keys are 403 insufficient_scope`, async () => {
			await expect_insufficient_scope(NARROW_SCOPES, (key) =>
				request_json(route.method, route.path, { headers: bearer(key) }),
			);
		});

		test(`${route.method} ${route.path}: devpad, all, project-scoped keys and a session are 200`, async () => {
			for (const headers of [
				bearer(keys_for_scope.get("devpad") ?? ""),
				bearer(keys_for_scope.get("all") ?? ""),
				bearer(keys_for_scope.get("project-scoped") ?? ""),
				cookie_header(),
			]) {
				const probe = await request_json(route.method, route.path, { headers });
				expect(probe.status).toBe(200);
			}
		});
	}

	test("POST /inbox/dismiss: unauthenticated 401, narrow keys 403, allowed callers 200", async () => {
		const unauth = await request_json("POST", "/inbox/dismiss", { body: { key: "unblocked:nope" } });
		expect(unauth.status).toBe(401);

		await expect_insufficient_scope(NARROW_SCOPES, (key) =>
			request_json("POST", "/inbox/dismiss", { headers: bearer(key), body: { key: "unblocked:nope" } }),
		);

		for (const headers of [
			bearer(keys_for_scope.get("devpad") ?? ""),
			bearer(keys_for_scope.get("all") ?? ""),
			bearer(keys_for_scope.get("project-scoped") ?? ""),
			cookie_header(),
		]) {
			// Dismiss is permissive on key shape — a bogus key still answers
			// 200, which is exactly the cheap "the middleware let me through"
			// proof.
			const probe = await request_json("POST", "/inbox/dismiss", {
				headers,
				body: { key: "unblocked:ks_probe" },
			});
			expect(probe.status).toBe(200);
		}
	});

	/* ─── the check principal's personal reads are excluded ─── */

	test("a check session is route-denied on the personal GETs (not on its allowlist)", async () => {
		for (const path of ["/inbox", "/inbox/digest", "/github/installations"]) {
			const probe = await request_json("GET", path, { headers: { authorization: `Session ${CHECK_TOKEN}` } });
			expect(probe.status).toBe(403);
			expect(error_of(probe)).toBe("check_principal_route_denied");
		}
	});

	/* ─── POST /issues/file-upstream ─── */

	const upstream_body = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
		target_repo: "ks-owner/never-installed",
		title: `Key scope probe ${crypto.randomUUID()}`,
		body: "scope matrix probe",
		consumer: { project_id: PROJECT_SCOPED },
		...overrides,
	});

	test("unauthenticated is a 401", async () => {
		const probe = await request_json("POST", "/issues/file-upstream", { body: upstream_body() });
		expect(probe.status).toBe(401);
	});

	test("narrow-scoped keys are 403 insufficient_scope before any resolution", async () => {
		await expect_insufficient_scope(NARROW_SCOPES, (key) =>
			request_json("POST", "/issues/file-upstream", { headers: bearer(key), body: upstream_body() }),
		);
	});

	test("devpad and all keys reach the handler (unknown repo → 404 repo_not_installed); a session too", async () => {
		for (const headers of [
			bearer(keys_for_scope.get("devpad") ?? ""),
			bearer(keys_for_scope.get("all") ?? ""),
			cookie_header(),
		]) {
			const probe = await request_json("POST", "/issues/file-upstream", {
				headers,
				body: upstream_body(),
			});
			expect(probe.status).toBe(404);
			expect(error_of(probe)).toBe("repo_not_installed");
		}
	});

	test("a project-scoped key with an unmapped target is a 404 (empty body, fail closed)", async () => {
		const probe = await request_json("POST", "/issues/file-upstream", {
			headers: bearer(keys_for_scope.get("project-scoped") ?? ""),
			body: upstream_body({ target_repo: REPO_UNMAPPED }),
		});
		expect(probe.status).toBe(404);
		expect(probe.json).toBeNull();
	});

	test("a project-scoped key with an out-of-scope mapped target is a 404", async () => {
		const probe = await request_json("POST", "/issues/file-upstream", {
			headers: bearer(keys_for_scope.get("project-scoped") ?? ""),
			body: upstream_body({ target_repo: REPO_MAPPED }),
		});
		expect(probe.status).toBe(404);
		expect(probe.json).toBeNull();
	});
});
