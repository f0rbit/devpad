import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { ApiClient } from "@devpad/api";
import type { SessionIntrospectionResult } from "@devpad/schema/contracts";
import { ProfileTimelineResponseSchema, ProfileVisibilitySchema } from "@devpad/schema/media";
import { z } from "zod";
import { dev_session_introspector } from "../../packages/worker/src/lib/session-introspector.js";
import { setupIntegration } from "../shared/base-integration-test";
import { createUserSessionCookie } from "../shared/test-utils";
import { TestDataFactory } from "./factories";
import { TEST_BASE_URL, TEST_USER_ID } from "./setup";

/**
 * task 1.5 — media routes: 401 (never 500) without auth, the API-key scope
 * matrix (`all`/`media` only; project-scoped keys denied) without changing
 * what the same keys reach on projects + blog, the visibility routes, the
 * profile timeline's date-bounded query, and the check principal's single
 * allowlisted media read.
 */

const t = setupIntegration();

const ALLOWLISTED_SLUG = "public-timeline";
const other_slug = `media-routes-${String(Date.now())}-${Math.random().toString(36).slice(2, 8)}`;

const profile_id_schema = z.object({ id: z.string() });
const profile_wrapped_schema = z.object({ profile: profile_id_schema });

const profile_id_of = (value: unknown): string => {
	const wrapped = profile_wrapped_schema.safeParse(value);
	if (wrapped.success) return wrapped.data.profile.id;
	return profile_id_schema.parse(value).id;
};

type RequestOptions = { method?: string; headers?: Record<string, string>; body?: string };

const bearer = (key: string, init: RequestOptions = {}): RequestInit => ({
	...init,
	headers: { Authorization: `Bearer ${key}`, ...init.headers },
});

const json_of = async (response: Response): Promise<unknown> => {
	const body: unknown = await response.json();
	return body;
};

const mint_key = async (scope: "devpad" | "blog" | "media" | "pulse" | "all", project_id?: string): Promise<string> => {
	const result = await t.client.auth.keys.create({ name: `media-routes-${scope}`, scope, project_id });
	if (!result.ok) throw new Error(`mint ${scope} key failed: ${result.error.message}`);
	return result.value.key.raw_key;
};

const check_session = (): SessionIntrospectionResult => ({
	active: true,
	sub: "check-ci",
	scope: ["check:read"],
	package_ids: [],
	trust_policy_id: "trust_media_routes_test",
	expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
});

const CHECK_TOKEN = "media-routes-check-tok";
const with_session = (init: RequestOptions = {}): RequestInit => ({
	...init,
	headers: { Authorization: `Session ${CHECK_TOKEN}`, ...init.headers },
});

describe("media routes (task 1.5)", () => {
	const state = {
		allowlisted_profile_id: "",
		created_allowlisted: false,
		other_profile_id: "",
		project_id: "",
		cookie: "",
		keys: { devpad: "", blog: "", pulse: "", media: "", all: "", project_scoped: "" },
	};

	const media: { client: ApiClient } = { client: t.client };

	beforeAll(async () => {
		const project = await t.client.projects.create(
			TestDataFactory.createRealisticProject(TEST_USER_ID, { project_id: "devpad", name: "devpad" }),
		);
		if (!project.ok) throw new Error(`seed project failed: ${project.error.message}`);
		t.cleanup.registerProject(project.value);
		state.project_id = project.value.id;

		state.keys = {
			devpad: await mint_key("devpad"),
			blog: await mint_key("blog"),
			pulse: await mint_key("pulse"),
			media: await mint_key("media"),
			all: await mint_key("all"),
			project_scoped: await mint_key("all", state.project_id),
		};
		// the shared client's key is `devpad`-scoped, which media now refuses
		media.client = new ApiClient({ api_key: state.keys.all, base_url: TEST_BASE_URL });

		const existing = await media.client.media.profiles.list();
		if (!existing.ok) throw new Error(`list profiles failed: ${existing.error.message}`);
		const found = existing.value.find((p) => p.slug === ALLOWLISTED_SLUG);
		if (found) {
			state.allowlisted_profile_id = found.id;
		} else {
			const created = await media.client.media.profiles.create({ slug: ALLOWLISTED_SLUG, name: "Public timeline" });
			if (!created.ok) throw new Error(`create allowlisted profile failed: ${created.error.message}`);
			state.allowlisted_profile_id = profile_id_of(created.value);
			state.created_allowlisted = true;
		}

		const other = await media.client.media.profiles.create({ slug: other_slug, name: "Other profile" });
		if (!other.ok) throw new Error(`create other profile failed: ${other.error.message}`);
		state.other_profile_id = profile_id_of(other.value);

		state.cookie = await createUserSessionCookie();
		dev_session_introspector().register(CHECK_TOKEN, check_session());
	});

	afterAll(async () => {
		const deleted = await media.client.media.profiles.delete(state.other_profile_id);
		expect(deleted.ok).toBe(true);
		if (!state.created_allowlisted) return;
		const deleted_allowlisted = await media.client.media.profiles.delete(state.allowlisted_profile_id);
		expect(deleted_allowlisted.ok).toBe(true);
	});

	describe("unauthenticated", () => {
		test("every media route prefix answers 401, never 500", async () => {
			const paths = [
				"/profiles",
				`/profiles/${ALLOWLISTED_SLUG}/timeline`,
				"/profiles/some-id/visibility",
				"/connections?profile_id=x",
				`/timeline/${TEST_USER_ID}`,
				`/timeline/${TEST_USER_ID}/raw/github?account_id=x`,
				"/credentials/reddit",
			];
			for (const path of paths) {
				const response = await fetch(`${TEST_BASE_URL}${path}`);
				expect({ path, status: response.status }).toEqual({ path, status: 401 });
			}
			const put = await fetch(`${TEST_BASE_URL}/profiles/some-id/visibility/repos`, {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ repo: "a/b", visible: false, commits: false, pull_requests: false }),
			});
			expect(put.status).toBe(401);
		});
	});

	describe("API-key scope", () => {
		const timeline_url = () => `${TEST_BASE_URL}/profiles/${ALLOWLISTED_SLUG}/timeline?limit=5`;

		test("all and media keys read the profile timeline", async () => {
			for (const key of [state.keys.all, state.keys.media]) {
				const response = await fetch(timeline_url(), bearer(key));
				expect(response.status).toBe(200);
				expect(ProfileTimelineResponseSchema.safeParse(await json_of(response)).success).toBe(true);
			}
		});

		test("devpad, blog and pulse keys get 403 on every media prefix", async () => {
			for (const key of [state.keys.devpad, state.keys.blog, state.keys.pulse]) {
				for (const path of ["/profiles", `/profiles/${ALLOWLISTED_SLUG}/timeline`, `/timeline/${TEST_USER_ID}`]) {
					const response = await fetch(`${TEST_BASE_URL}${path}`, bearer(key));
					expect({ path, status: response.status }).toEqual({ path, status: 403 });
				}
			}
		});

		test("a project-scoped key gets 403 on media, even with scope all", async () => {
			const response = await fetch(timeline_url(), bearer(state.keys.project_scoped));
			expect(response.status).toBe(403);
			const profiles = await fetch(`${TEST_BASE_URL}/profiles`, bearer(state.keys.project_scoped));
			expect(profiles.status).toBe(403);
		});

		test("the same keys still reach projects and blog exactly as before", async () => {
			for (const key of [state.keys.devpad, state.keys.blog, state.keys.pulse, state.keys.media, state.keys.all]) {
				const projects = await fetch(`${TEST_BASE_URL}/projects`, bearer(key));
				expect(projects.status).toBe(200);
				const posts = await fetch(`${TEST_BASE_URL}/blog/posts`, bearer(key));
				expect(posts.status).toBe(200);
			}
			const scoped_project = await fetch(
				`${TEST_BASE_URL}/projects?id=${state.project_id}`,
				bearer(state.keys.project_scoped),
			);
			expect(scoped_project.status).toBe(200);
		});
	});

	describe("profile timeline query", () => {
		const url = (query: string) => `${TEST_BASE_URL}/profiles/${ALLOWLISTED_SLUG}/timeline?${query}`;

		test("since/before as dates return a ProfileTimelineResponse", async () => {
			const response = await fetch(url("since=2025-01-01&before=2026-12-01&limit=10"), bearer(state.keys.all));
			expect(response.status).toBe(200);
			const parsed = ProfileTimelineResponseSchema.parse(await json_of(response));
			expect(parsed.meta.profile_slug).toBe(ALLOWLISTED_SLUG);
			expect(parsed.data.groups).toEqual([]);
			expect(parsed.meta.has_more).toBe(false);
		});

		test("non-date bounds and out-of-range limits are 400", async () => {
			for (const query of ["before=2026-12-01T00:00:00.000Z", "since=yesterday", "limit=0", "limit=501"]) {
				const response = await fetch(url(query), bearer(state.keys.all));
				expect({ query, status: response.status }).toEqual({ query, status: 400 });
			}
		});

		test("an unknown slug is 404", async () => {
			const response = await fetch(`${TEST_BASE_URL}/profiles/no-such-profile-xyz/timeline`, bearer(state.keys.all));
			expect(response.status).toBe(404);
		});
	});

	describe("visibility routes", () => {
		test("GET lists the profile's repos (none without a GitHub account)", async () => {
			const response = await fetch(
				`${TEST_BASE_URL}/profiles/${state.other_profile_id}/visibility`,
				bearer(state.keys.media),
			);
			expect(response.status).toBe(200);
			expect(ProfileVisibilitySchema.parse(await json_of(response))).toEqual({ repos: [] });
		});

		test("GET on an unknown profile is 404", async () => {
			const response = await fetch(`${TEST_BASE_URL}/profiles/no-such-profile/visibility`, bearer(state.keys.all));
			expect(response.status).toBe(404);
		});

		test("PUT validates its body (400) and needs a GitHub account (404)", async () => {
			const put = (body: string) =>
				fetch(
					`${TEST_BASE_URL}/profiles/${state.other_profile_id}/visibility/repos`,
					bearer(state.keys.all, { method: "PUT", headers: { "Content-Type": "application/json" }, body }),
				);

			expect((await put("not json")).status).toBe(400);
			const visible_without_types = JSON.stringify({
				repo: "f0rbit/devpad",
				visible: true,
				commits: false,
				pull_requests: false,
			});
			expect((await put(visible_without_types)).status).toBe(400);

			const valid = JSON.stringify({ repo: "f0rbit/devpad", visible: true, commits: true, pull_requests: false });
			expect((await put(valid)).status).toBe(404);
		});

		test("a session cookie (user channel) reaches the visibility listing", async () => {
			const response = await fetch(`${TEST_BASE_URL}/profiles/${state.other_profile_id}/visibility`, {
				headers: { Cookie: state.cookie },
			});
			expect(response.status).toBe(200);
		});
	});

	describe("check principal", () => {
		test("reads the allowlisted profile timeline", async () => {
			const response = await fetch(`${TEST_BASE_URL}/profiles/${ALLOWLISTED_SLUG}/timeline?limit=5`, with_session());
			expect(response.status).toBe(200);
			expect(ProfileTimelineResponseSchema.safeParse(await json_of(response)).success).toBe(true);
		});

		test("any other slug or media route is 404", async () => {
			const paths = [
				`/profiles/${other_slug}/timeline`,
				`/profiles/${ALLOWLISTED_SLUG}/stats`,
				"/profiles",
				`/profiles/${state.allowlisted_profile_id}`,
				`/profiles/${state.allowlisted_profile_id}/visibility`,
				"/connections?profile_id=x",
				`/timeline/${TEST_USER_ID}`,
				"/credentials/reddit",
			];
			for (const path of paths) {
				const response = await fetch(`${TEST_BASE_URL}${path}`, with_session());
				expect({ path, status: response.status }).toEqual({ path, status: 404 });
			}
		});

		test("writes stay 403 read-only, even on the allowlisted profile", async () => {
			const response = await fetch(
				`${TEST_BASE_URL}/profiles/${state.allowlisted_profile_id}/visibility/repos`,
				with_session({
					method: "PUT",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ repo: "a/b", visible: false, commits: false, pull_requests: false }),
				}),
			);
			expect(response.status).toBe(403);
		});
	});
});
