/**
 * `GET /profiles/:slug/stats` end to end: exact totals over the profile's whole
 * visible timeline, from the same GitHub REST fake + sync as the render crawl
 * (`media_github_account` with 120 history commits). Alpha and secret are shown,
 * beta stays hidden — the dashboard fixture: 124 commits + 2 PRs = 126 entries.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ProfileStats, ProfileTimelineResponse } from "@devpad/api";
import { z } from "zod";
import { github_rest_fake, media_github_account } from "../e2e/fixtures/media-github";
import { setupIntegration } from "../shared/base-integration-test";
import { TEST_BASE_URL } from "./setup";
import { setup_media_client } from "./media-client";

const t = setupIntegration();
const m = setup_media_client(t);

const run_id = `${String(Date.now())}-${Math.random().toString(36).slice(2, 8)}`;
const USERNAME = `stats-${run_id}`;
const TOKEN = `media-stats-token-${run_id}`;
const SLUG = `media-stats-${run_id}`;
const HISTORY_COMMITS = 120;
const EXPECTED_SYNCED_COMMITS = HISTORY_COMMITS + 8;

const SYNC_POLLS = 100;
const SYNC_POLL_MS = 100;

const unwrap = <T>(label: string, result: { ok: true; value: T } | { ok: false; error: { message: string } }): T => {
	if (result.ok) return result.value;
	throw new Error(`${label}: ${result.error.message}`);
};

const created_profile = z.object({ profile: z.object({ id: z.string() }) });
const created_account = z.object({ account_id: z.string() });

const state = { profile_id: "", account_id: "" };

const stats = async (): Promise<ProfileStats> => unwrap("stats", await m.client.media.profiles.stats(SLUG));

const show = async (name: string): Promise<void> => {
	unwrap(
		`show ${name}`,
		await m.client.media.profiles.visibility.set_repo(state.profile_id, {
			repo: `${USERNAME}/${name}`,
			visible: true,
			commits: true,
			pull_requests: true,
		}),
	);
};

const wait_for_sync = async (): Promise<void> => {
	for (let attempt = 0; attempt < SYNC_POLLS; attempt++) {
		const repos = unwrap("visibility", await m.client.media.profiles.visibility.get(state.profile_id)).repos;
		const commits = repos.reduce((total, repo) => total + repo.commits.total, 0);
		if (repos.length === 3 && commits === EXPECTED_SYNCED_COMMITS) return;
		await Bun.sleep(SYNC_POLL_MS);
	}
	throw new Error("GitHub sync never completed");
};

/** Entries the way the stats count them: one per commit inside a commit group, one per other item. */
const timeline_entries = (response: ProfileTimelineResponse) =>
	response.data.groups.flatMap((group) =>
		group.items.flatMap((entry) =>
			entry.type === "commit_group"
				? entry.commits.map((commit) => ({ type: commit.type, date: group.date }))
				: [{ type: entry.type, date: group.date }],
		),
	);

beforeAll(async () => {
	github_rest_fake.register(TOKEN, media_github_account(USERNAME, { history_commits: HISTORY_COMMITS }));
	const profile = unwrap("create profile", await m.client.media.profiles.create({ slug: SLUG, name: "Stats profile" }));
	state.profile_id = created_profile.parse(profile).profile.id;
	const account = unwrap(
		"create connection",
		await m.client.media.connections.create({
			profile_id: state.profile_id,
			platform: "github",
			access_token: TOKEN,
			platform_user_id: `gh-${run_id}`,
			platform_username: USERNAME,
		}),
	);
	state.account_id = created_account.parse(account).account_id;
	unwrap("refresh", await m.client.media.connections.refresh(state.account_id));
	await wait_for_sync();
});

afterAll(async () => {
	github_rest_fake.unregister(TOKEN);
	if (state.account_id !== "") unwrap("delete connection", await m.client.media.connections.delete(state.account_id));
	if (state.profile_id !== "") unwrap("delete profile", await m.client.media.profiles.delete(state.profile_id));
});

describe("media profile stats", () => {
	test("a profile with every repo hidden has zero totals", async () => {
		const response = await stats();
		expect(response.meta.profile_slug).toBe(SLUG);
		expect(response.data).toMatchObject({
			total_entries: 0,
			active_days: 0,
			last_activity: null,
			platforms: [],
			content_types: [],
		});
		expect(response.data.activity.days).toEqual({});
	});

	test("totals cover the whole visible timeline: 126 entries, 124 commits", async () => {
		await show("alpha");
		await show("secret");
		const { data } = await stats();

		expect(data.total_entries).toBe(126);
		expect(data.platforms).toEqual([{ platform: "github", count: 126 }]);
		expect(data.content_types).toEqual([
			{ type: "commit", count: 124 },
			{ type: "pull_request", count: 2 },
		]);
		// 120 history days + a, b, c + PR #1 + secret's commit + PR #3, one day each.
		expect(data.active_days).toBe(126);
	});

	test("the heatmap window holds exactly the visible entries per day", async () => {
		const { data } = await stats();
		const { since, until, days } = data.activity;

		const span_days = (Date.parse(until) - Date.parse(since)) / 86_400_000 + 1;
		expect(span_days).toBe(371);
		expect(until).toBe(new Date().toISOString().slice(0, 10));

		const counts = Object.values(days);
		expect(counts.length).toBe(126);
		expect(counts.reduce((total, count) => total + count, 0)).toBe(126);
		expect(Object.keys(days).every((day) => day >= since && day <= until)).toBe(true);
	});

	test("stats agree with the timeline they summarise", async () => {
		const [{ data }, timeline] = await Promise.all([stats(), m.client.media.profiles.timeline(SLUG, { limit: 500 })]);
		const full = unwrap("timeline", timeline);
		expect(full.meta.has_more).toBe(false);

		const entries = timeline_entries(full);
		expect(entries.length).toBe(data.total_entries);
		expect(new Set(entries.map((entry) => entry.date)).size).toBe(data.active_days);
		const newest = full.data.groups.at(0)?.items.at(0);
		expect(newest !== undefined && newest.type !== "commit_group" ? newest.timestamp : null).toBe(data.last_activity);
	});

	test("hidden repos never count: beta stays out", async () => {
		const { data } = await stats();
		const full = unwrap("timeline", await m.client.media.profiles.timeline(SLUG, { limit: 500 }));
		const repos = new Set(
			full.data.groups.flatMap((group) =>
				group.items.flatMap((entry) => {
					if (entry.type === "commit_group") return [entry.repo];
					return entry.payload.type === "pull_request" ? [entry.payload.repo] : [];
				}),
			),
		);
		const listed = [...repos];
		listed.sort();
		expect(listed).toEqual([`${USERNAME}/alpha`, `${USERNAME}/secret`]);
		expect(data.total_entries).toBe(126);
	});

	test("an unknown slug is 404", async () => {
		const result = await m.client.media.profiles.stats(`missing-${run_id}`);
		expect(result.ok).toBe(false);
	});

	test("a key without the media scope is refused", async () => {
		const minted = unwrap("mint devpad key", await t.client.auth.keys.create({ name: "media-stats", scope: "devpad" }));
		const response = await fetch(`${TEST_BASE_URL}/profiles/${SLUG}/stats`, {
			headers: { Authorization: `Bearer ${minted.key.raw_key}` },
		});
		expect(response.status).toBe(403);
	});

	test("anonymous callers are refused", async () => {
		const response = await fetch(`${TEST_BASE_URL}/profiles/${SLUG}/stats`);
		expect(response.status).toBe(401);
	});
});
