import { describe, expect, it } from "bun:test";
import { ApiClient } from "../../../src/api-client";
import type { FetchFn } from "../../../src/request";

type Captured = { url: string; method: string; body: string | null };

const json_response = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const url_of = (input: string | URL | Request): string => {
	if (typeof input === "string") return input;
	if (input instanceof URL) return input.toString();
	return input.url;
};

const body_of = (init?: RequestInit): string | null => (typeof init?.body === "string" ? init.body : null);

const client_with = (respond: (captured: Captured) => Response): { client: ApiClient; calls: Captured[] } => {
	const calls: Captured[] = [];
	const custom_fetch: FetchFn = async (input, init) => {
		const captured: Captured = { url: url_of(input), method: init?.method ?? "GET", body: body_of(init) };
		calls.push(captured);
		return respond(captured);
	};
	const client = new ApiClient({ base_url: "http://test.localhost/api/v1", api_key: "test-api-key", custom_fetch });
	return { client, calls };
};

const profile_timeline = {
	meta: {
		profile_id: "profile_1",
		profile_slug: "public-timeline",
		profile_name: "Public",
		generated_at: "2026-12-01T00:00:00.000Z",
		has_more: true,
		next_before: "2026-11-20",
	},
	data: {
		groups: [
			{
				date: "2026-11-21",
				items: [
					{
						type: "commit_group",
						repo: "f0rbit/devpad",
						branch: "main",
						date: "2026-11-21",
						commits: [
							{
								id: "commit_1",
								platform: "github",
								type: "commit",
								timestamp: "2026-11-21T10:00:00.000Z",
								title: "fix things",
								url: "https://github.com/f0rbit/devpad/commit/abc",
								payload: {
									type: "commit",
									sha: "abc",
									message: "fix things",
									repo: "f0rbit/devpad",
									branch: "main",
								},
							},
						],
					},
				],
			},
		],
	},
};

const visibility = {
	repos: [
		{
			full_name: "f0rbit/devpad",
			is_private: false,
			pushed_at: "2026-11-21T10:00:00Z",
			visible: true,
			commits: { total: 4, visible: 4, enabled: true },
			pull_requests: { total: 2, visible: 0, enabled: false },
		},
	],
};

describe("media.profiles.timeline", () => {
	it("parses the {meta, data} wire shape and forwards limit/before/since", async () => {
		const { client, calls } = client_with(() => json_response(profile_timeline));

		const result = await client.media.profiles.timeline("public-timeline", {
			limit: 5,
			before: "2026-11-21",
			since: "2025-11-21",
		});

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.meta.next_before).toBe("2026-11-20");
		expect(result.value.data.groups).toHaveLength(1);
		const url = new URL(calls[0]?.url ?? "");
		expect(url.pathname).toBe("/api/v1/profiles/public-timeline/timeline");
		expect(url.searchParams.get("limit")).toBe("5");
		expect(url.searchParams.get("before")).toBe("2026-11-21");
		expect(url.searchParams.get("since")).toBe("2025-11-21");
	});

	it("rejects the legacy {groups} Timeline body instead of returning a typed lie", async () => {
		const { client } = client_with(() =>
			json_response({ user_id: "u", generated_at: "2026-12-01T00:00:00.000Z", groups: [] }),
		);

		const result = await client.media.profiles.timeline("public-timeline");

		expect(result.ok).toBe(false);
	});
});

describe("media.profiles.visibility", () => {
	it("get parses the repo listing", async () => {
		const { client, calls } = client_with(() => json_response(visibility));

		const result = await client.media.profiles.visibility.get("profile_1");

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.repos[0]?.commits.enabled).toBe(true);
		expect(new URL(calls[0]?.url ?? "").pathname).toBe("/api/v1/profiles/profile_1/visibility");
	});

	it("get rejects a malformed listing", async () => {
		const { client } = client_with(() => json_response({ repos: [{ full_name: "x" }] }));

		const result = await client.media.profiles.visibility.get("profile_1");

		expect(result.ok).toBe(false);
	});

	it("set_repo PUTs the input and parses the echoed state", async () => {
		const input = { repo: "f0rbit/devpad", visible: true, commits: true, pull_requests: false };
		const { client, calls } = client_with(() => json_response(input));

		const result = await client.media.profiles.visibility.set_repo("profile_1", input);

		expect(result.ok).toBe(true);
		const call = calls[0];
		expect(call?.method).toBe("PUT");
		expect(new URL(call?.url ?? "").pathname).toBe("/api/v1/profiles/profile_1/visibility/repos");
		const sent: unknown = JSON.parse(call?.body ?? "null");
		expect(sent).toEqual(input);
	});

	it("set_repo surfaces a server rejection as an error result", async () => {
		const { client } = client_with(() => json_response({ error: "Invalid request body" }, 400));

		const result = await client.media.profiles.visibility.set_repo("profile_1", {
			repo: "f0rbit/devpad",
			visible: false,
			commits: false,
			pull_requests: false,
		});

		expect(result.ok).toBe(false);
	});
});
