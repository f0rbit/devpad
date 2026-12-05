import { Database as BunSqlite } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { getServerApiClient } from "@devpad/core/ui/api-client";
import { resolveAuth as ssrResolveAuth } from "@devpad/core/ui/middleware";
import { createBunDatabase, migrateBunDatabase } from "@devpad/schema/database/bun";
import { project, session, user } from "@devpad/schema/database/schema";
import type { Database } from "@devpad/schema/database/types";
import type { SessionIntrospectionResult } from "@devpad/schema/contracts";
import { createUnifiedWorker } from "../index.js";
import { in_memory_session_introspector } from "../lib/session-introspector.js";
import { strip_internal_auth_headers } from "../lib/strip-internal-headers.js";

const ENV = {
	ENVIRONMENT: "test",
	API_URL: "http://localhost:8787",
	FRONTEND_URL: "http://localhost:3000",
	GITHUB_CLIENT_ID: "id",
	GITHUB_CLIENT_SECRET: "secret",
	JWT_SECRET: "jwt",
	ENCRYPTION_KEY: "key",
	REDDIT_CLIENT_ID: "id",
	REDDIT_CLIENT_SECRET: "secret",
	TWITTER_CLIENT_ID: "id",
	TWITTER_CLIENT_SECRET: "secret",
};

const noop_ctx: ExecutionContext = {
	waitUntil: () => {},
	passThroughOnException: () => {},
	props: {},
};

const FORGED = JSON.stringify({ id: "victim", github_id: 1, name: "victim", task_view: "list" });

const seed_session = async (): Promise<Database> => {
	const sqlite = new BunSqlite(":memory:");
	migrateBunDatabase(sqlite);
	const db = createBunDatabase(sqlite);
	await db.insert(user).values({ id: "real-user", github_id: 42, name: "real", email: "real@test.example" });
	await db.insert(session).values({
		id: "sess-1",
		userId: "real-user",
		expiresAt: Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 29,
		access_token: "tok",
	});
	return db;
};

/**
 * phase 3 (task 3.4a) — the local D1 the check principal's owner and
 * allowlisted projects resolve against (`ENVIRONMENT: "test"` allows the
 * `devpad` project name).
 */
const seed_check_projects = async (): Promise<Database> => {
	const sqlite = new BunSqlite(":memory:");
	migrateBunDatabase(sqlite);
	const db = createBunDatabase(sqlite);
	await db
		.insert(user)
		.values({ id: "check-owner", github_id: 7, name: "check owner", email: "check-owner@test.example" });
	await db.insert(project).values({
		id: "project_check_devpad",
		owner_id: "check-owner",
		project_id: "devpad",
		name: "devpad",
	});
	return db;
};

const capture = () => {
	const seen: Headers[] = [];
	const handler = {
		fetch: async (request: Request, _env: Record<string, unknown>, _ctx: ExecutionContext) => {
			seen.push(request.headers);
			return new Response("ok");
		},
	};
	return { seen, handler };
};

const build = (db?: Database) => {
	const { seen, handler } = capture();
	const worker = createUnifiedWorker({ devpad: handler, blog: handler, media: handler }, { open_db: () => db });
	return { seen, worker };
};

const build_with_introspector = (
	db: Database | undefined,
	introspector: ReturnType<typeof in_memory_session_introspector>,
) => {
	const { seen, handler } = capture();
	const worker = createUnifiedWorker(
		{ devpad: handler, blog: handler, media: handler },
		{ open_db: () => db, session_introspector: introspector },
	);
	return { seen, worker };
};

const check_session = (scope: readonly string[] = ["check:read"]): SessionIntrospectionResult => ({
	active: true,
	sub: "check-ci",
	scope: [...scope],
	package_ids: [],
	trust_policy_id: "trust_edge_test",
	expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
});

describe("strip_internal_auth_headers", () => {
	it("removes x-auth-*, x-devpad-* and x-test-user case-insensitively, keeps the rest", () => {
		const req = new Request("http://localhost/", {
			headers: {
				"X-Auth-User": FORGED,
				"x-AUTH-session-id": "s",
				"X-Devpad-Actor": "a",
				"X-Test-User": "true",
				Accept: "text/html",
				Cookie: "auth_session=abc",
			},
		});
		const clean = strip_internal_auth_headers(req);
		expect(Array.from(clean.headers.keys()).toSorted()).toEqual(["accept", "cookie"]);
	});

	it("does not mutate the original request and returns it untouched when nothing to strip", () => {
		const dirty = new Request("http://localhost/", { headers: { "X-Auth-User": FORGED } });
		strip_internal_auth_headers(dirty);
		expect(dirty.headers.get("x-auth-user")).toBe(FORGED);

		const plain = new Request("http://localhost/", { headers: { Accept: "*/*" } });
		expect(strip_internal_auth_headers(plain)).toBe(plain);
	});
});

describe("edge auth header trust", () => {
	it("forged X-Auth-User with no cookie never reaches the SSR handler", async () => {
		const db = await seed_session();
		const { seen, worker } = build(db);
		const res = await worker.fetch(
			new Request("http://localhost/", {
				headers: { "X-Auth-User": FORGED, "X-Auth-Session-Id": "forged", "X-Test-User": "true" },
			}),
			ENV,
			noop_ctx,
		);
		expect(res.status).toBe(200);
		expect(seen).toHaveLength(1);
		expect(seen[0]?.get("x-auth-user")).toBeNull();
		expect(seen[0]?.get("x-auth-session-id")).toBeNull();
		expect(seen[0]?.get("x-test-user")).toBeNull();
	});

	it("forged headers with an invalid session cookie are stripped too", async () => {
		const db = await seed_session();
		const { seen, worker } = build(db);
		const headers = { "X-Auth-User": FORGED, Cookie: "auth_session=nope" };
		await worker.fetch(new Request("http://localhost/", { headers }), ENV, noop_ctx);
		expect(seen[0]?.get("x-auth-user")).toBeNull();
	});

	it("forged headers with no DB available are stripped", async () => {
		const { seen, worker } = build(undefined);
		await worker.fetch(new Request("http://localhost/", { headers: { "X-Auth-User": FORGED } }), ENV, noop_ctx);
		expect(seen[0]?.get("x-auth-user")).toBeNull();
	});

	it("a valid session gets the server-set value even when the client also forged one", async () => {
		const db = await seed_session();
		const { seen, worker } = build(db);
		await worker.fetch(
			new Request("http://localhost/", {
				headers: { "X-Auth-User": FORGED, "X-Auth-Session-Id": "forged", Cookie: "auth_session=sess-1" },
			}),
			ENV,
			noop_ctx,
		);
		const header = seen[0]?.get("x-auth-user") ?? "";
		expect(header).not.toBe(FORGED);
		const parsed: unknown = JSON.parse(header);
		expect(parsed).toEqual({ id: "real-user", github_id: 42, name: "real", task_view: "list" });
		expect(seen[0]?.get("x-auth-session-id")).toBe("sess-1");
	});
});

describe("check principal at the edge (task 3.4a)", () => {
	it("a valid check session reaches SSR as the resolved owner with the check sentinel", async () => {
		const db = await seed_check_projects();
		const introspector = in_memory_session_introspector();
		introspector.register("edge-tok-active", check_session());
		const { seen, worker } = build_with_introspector(db, introspector);

		const res = await worker.fetch(
			new Request("http://localhost/project/devpad", { headers: { Authorization: "Session edge-tok-active" } }),
			ENV,
			noop_ctx,
		);
		expect(res.status).toBe(200);
		const parsed: unknown = JSON.parse(seen[0]?.get("x-auth-user") ?? "{}");
		expect(parsed).toEqual({ id: "check-owner", github_id: 7, name: "check owner", task_view: "list" });
		expect(seen[0]?.get("x-auth-session-id")).toBe("check");
	});

	it("wrong-scope, expired and unknown sessions render anonymously", async () => {
		const db = await seed_check_projects();
		const introspector = in_memory_session_introspector();
		introspector.register("edge-tok-scope", check_session(["runs:events"]));
		introspector.register("edge-tok-expired", { active: false, reason: "token_expired" });
		const { seen, worker } = build_with_introspector(db, introspector);

		for (const token of ["edge-tok-scope", "edge-tok-expired", "edge-tok-unknown"]) {
			await worker.fetch(
				new Request("http://localhost/project/devpad", { headers: { Authorization: `Session ${token}` } }),
				ENV,
				noop_ctx,
			);
			expect(seen.at(-1)?.get("x-auth-user")).toBeNull();
			expect(seen.at(-1)?.get("x-auth-session-id")).toBeNull();
		}
	});

	it("a forged X-Auth-User check header without a valid session is stripped", async () => {
		const db = await seed_check_projects();
		const introspector = in_memory_session_introspector();
		introspector.register("edge-tok-active", check_session());
		const { seen, worker } = build_with_introspector(db, introspector);

		await worker.fetch(
			new Request("http://localhost/", {
				headers: {
					"X-Auth-User": FORGED,
					"X-Auth-Session-Id": "check",
					Authorization: "Session edge-tok-expired-but-not-registered",
				},
			}),
			ENV,
			noop_ctx,
		);
		expect(seen[0]?.get("x-auth-user")).toBeNull();
		expect(seen[0]?.get("x-auth-session-id")).toBeNull();
	});

	it("an unbound introspector renders Session requests anonymously", async () => {
		const db = await seed_check_projects();
		const { seen, worker } = build(db);
		await worker.fetch(
			new Request("http://localhost/", { headers: { Authorization: "Session edge-tok-active" } }),
			ENV,
			noop_ctx,
		);
		expect(seen[0]?.get("x-auth-user")).toBeNull();
	});

	it("SSR data fetches forward the Session header for the check sentinel", async () => {
		const request = new Request("http://localhost/project/devpad", {
			headers: {
				"X-Auth-User": JSON.stringify({ id: "check-owner", github_id: 7, name: "check owner", task_view: "list" }),
				"X-Auth-Session-Id": "check",
				Authorization: "Session edge-tok-forwarded",
			},
		});
		const cookies = {
			get: (_name: string) => undefined,
			set: (_name: string, _value: string, _options: Record<string, unknown>) => {},
		};
		const auth = await ssrResolveAuth(request, cookies, "");
		expect(auth.user).toEqual({ id: "check-owner", github_id: 7, name: "check owner", task_view: "list" });
		expect(auth.session?.id).toBe("check");

		const captured_authorization = { value: null as string | null };
		const internal_api = {
			fetch: async (forwarded: Request, _env: unknown, _ctx: unknown): Promise<Response> => {
				captured_authorization.value = forwarded.headers.get("authorization");
				return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
			},
		};
		const client = getServerApiClient({
			session: auth.session,
			runtime: { env: { API_URL: "http://localhost:8787", internal_api } },
		});
		const projects_result = await client.projects.list();
		expect(projects_result.ok).toBe(true);
		expect(captured_authorization.value).toBe("Session edge-tok-forwarded");
	});
});
