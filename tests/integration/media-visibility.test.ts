/**
 * Repo visibility end to end through the HTTP API (task 1.8): a GitHub
 * connection synced from the GitHub REST fake (`tests/e2e/fixtures/media-github.ts`)
 * into real corpus stores, then `client.media.profiles.visibility.*` decides
 * what `client.media.profiles.timeline` renders. Runs on both integration
 * targets — the fake is wired into each by `setup.ts`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ProfileRepoVisibility, ProfileTimelineResponse } from "@devpad/api";
import { z } from "zod";
import { github_rest_fake, media_github_account } from "../e2e/fixtures/media-github";
import { setupIntegration } from "../shared/base-integration-test";
import { setup_media_client } from "./media-client";

const t = setupIntegration();
const m = setup_media_client(t);

const run_id = `${String(Date.now())}-${Math.random().toString(36).slice(2, 8)}`;
const USERNAME = `vis-${run_id}`;
const TOKEN = `media-visibility-token-${run_id}`;
const SLUG = `media-visibility-${run_id}`;
const ALPHA = `${USERNAME}/alpha`;
const BETA = `${USERNAME}/beta`;
const SECRET = `${USERNAME}/secret`;
const sha = (char: string): string => char.repeat(40);

const SYNC_POLLS = 100;
const SYNC_POLL_MS = 100;
const EXPECTED_TOTALS = { commits: 8, pull_requests: 3 };

const unwrap = <T>(label: string, result: { ok: true; value: T } | { ok: false; error: { message: string } }): T => {
	if (result.ok) return result.value;
	throw new Error(`${label}: ${result.error.message}`);
};

const created_profile = z.object({ profile: z.object({ id: z.string() }) });
const created_account = z.object({ account_id: z.string() });

const state = { profile_id: "", account_id: "" };

const timeline = async (params?: { limit?: number; before?: string; since?: string }) =>
	unwrap("timeline", await m.client.media.profiles.timeline(SLUG, params));

const visibility = async (): Promise<ProfileRepoVisibility[]> =>
	unwrap("visibility.get", await m.client.media.profiles.visibility.get(state.profile_id)).repos;

const set_repo = async (repo: string, commits: boolean, pull_requests: boolean): Promise<void> => {
	unwrap(
		`set_repo ${repo}`,
		await m.client.media.profiles.visibility.set_repo(state.profile_id, {
			repo,
			visible: commits || pull_requests,
			commits,
			pull_requests,
		}),
	);
};

/** Non-mutating ascending sort (this tsconfig targets ES2022, so no `toSorted`). */
const sorted = <T>(items: readonly T[], key: (item: T) => string = String): T[] => {
	const copy = [...items];
	copy.sort((a, b) => key(a).localeCompare(key(b)));
	return copy;
};

type Entry = ProfileTimelineResponse["data"]["groups"][number]["items"][number];

const entries = (response: ProfileTimelineResponse): Entry[] => response.data.groups.flatMap((group) => group.items);

/** Every standalone commit (inside commit groups) as `repo@sha`. */
const standalone_commits = (response: ProfileTimelineResponse): string[] =>
	sorted(
		entries(response)
			.flatMap((entry) => (entry.type === "commit_group" ? entry.commits : []))
			.flatMap((item) => (item.payload.type === "commit" ? [`${item.payload.repo}@${item.payload.sha}`] : [])),
	);

/** Every PR as `repo#number` with its attached commit shas. */
const pull_requests = (response: ProfileTimelineResponse): { id: string; commits: string[] }[] =>
	sorted(
		entries(response)
			.flatMap((entry) =>
				entry.type !== "commit_group" && entry.payload.type === "pull_request" ? [entry.payload] : [],
			)
			.map((pr) => ({ id: `${pr.repo}#${String(pr.number)}`, commits: sorted(pr.commits.map((c) => c.sha)) })),
		(pr) => pr.id,
	);

const repos_in = (response: ProfileTimelineResponse): string[] => [
	...new Set(
		entries(response).flatMap((entry) => {
			if (entry.type === "commit_group") return [entry.repo];
			return entry.payload.type === "commit" || entry.payload.type === "pull_request" ? [entry.payload.repo] : [];
		}),
	),
];

const repo_entry = (repos: readonly ProfileRepoVisibility[], full_name: string): ProfileRepoVisibility => {
	const found = repos.find((repo) => repo.full_name === full_name);
	if (found === undefined) throw new Error(`visibility listing has no ${full_name}`);
	return found;
};

const sum = (repos: readonly ProfileRepoVisibility[], pick: (repo: ProfileRepoVisibility) => number): number =>
	repos.reduce((total, repo) => total + pick(repo), 0);

/** The refresh route syncs in the background: wait (bounded) until every repo's stores are listed. */
const wait_for_sync = async (): Promise<ProfileRepoVisibility[]> => {
	let repos: ProfileRepoVisibility[] = [];
	for (let attempt = 0; attempt < SYNC_POLLS; attempt++) {
		repos = await visibility();
		const synced =
			repos.length === 3 &&
			sum(repos, (repo) => repo.commits.total) === EXPECTED_TOTALS.commits &&
			sum(repos, (repo) => repo.pull_requests.total) === EXPECTED_TOTALS.pull_requests;
		if (synced) return repos;
		await Bun.sleep(SYNC_POLL_MS);
	}
	throw new Error(`GitHub sync never completed: ${JSON.stringify(repos)}`);
};

beforeAll(async () => {
	github_rest_fake.register(TOKEN, media_github_account(USERNAME));
	const profile = await m.client.media.profiles.create({ slug: SLUG, name: "Visibility profile" });
	state.profile_id = created_profile.parse(unwrap("create profile", profile)).profile.id;
	const account = await m.client.media.connections.create({
		profile_id: state.profile_id,
		platform: "github",
		access_token: TOKEN,
		platform_user_id: `gh-${run_id}`,
		platform_username: USERNAME,
	});
	state.account_id = created_account.parse(unwrap("create connection", account)).account_id;
	unwrap("refresh", await m.client.media.connections.refresh(state.account_id));
	await wait_for_sync();
});

afterAll(async () => {
	github_rest_fake.unregister(TOKEN);
	if (state.profile_id !== "") unwrap("delete profile", await m.client.media.profiles.delete(state.profile_id));
});

describe("media repo visibility through the API", () => {
	test("every repo is hidden until included", async () => {
		const response = await timeline();
		expect(response.data.groups).toEqual([]);
		expect(response.meta).toMatchObject({ profile_slug: SLUG, has_more: false, next_before: null });

		const repos = await visibility();
		expect(repos.map((repo) => repo.full_name)).toEqual([SECRET, BETA, ALPHA]);
		for (const repo of repos) {
			expect(repo.visible).toBe(false);
			expect(repo.commits.visible).toBe(0);
			expect(repo.pull_requests.visible).toBe(0);
		}
		expect(repo_entry(repos, SECRET).is_private).toBe(true);
		expect(repo_entry(repos, ALPHA)).toMatchObject({
			is_private: false,
			commits: { total: 4, visible: 0, enabled: false },
			pull_requests: { total: 1, visible: 0, enabled: false },
		});
	});

	// With PRs hidden, PR #1 is never loaded, so its commit `d` is not folded into it and renders standalone.
	test("commits-only on alpha shows alpha's commits and nothing else", async () => {
		await set_repo(ALPHA, true, false);
		const response = await timeline();
		expect(standalone_commits(response)).toEqual(["a", "b", "c", "d"].map((char) => `${ALPHA}@${sha(char)}`));
		expect(pull_requests(response)).toEqual([]);
		expect(repos_in(response)).toEqual([ALPHA]);

		expect(repo_entry(await visibility(), ALPHA)).toMatchObject({
			visible: true,
			commits: { total: 4, visible: 4, enabled: true },
			pull_requests: { total: 1, visible: 0, enabled: false },
		});
	});

	test("PRs-only on beta shows beta's PR with its own commits, no standalone beta commits", async () => {
		await set_repo(BETA, false, true);
		const response = await timeline();
		expect(pull_requests(response)).toEqual([{ id: `${BETA}#7`, commits: [sha("1"), sha("f")] }]);
		expect(standalone_commits(response).filter((c) => c.startsWith(`${BETA}@`))).toEqual([]);
		expect(sorted(repos_in(response))).toEqual([ALPHA, BETA]);

		expect(repo_entry(await visibility(), BETA)).toMatchObject({
			visible: true,
			commits: { total: 3, visible: 0, enabled: false },
			pull_requests: { total: 1, visible: 1, enabled: true },
		});
	});

	test("a private repo renders once included and the listing counts it", async () => {
		await set_repo(SECRET, true, true);
		const response = await timeline();
		expect(standalone_commits(response)).toContain(`${SECRET}@${sha("2")}`);
		expect(pull_requests(response).map((pr) => pr.id)).toContain(`${SECRET}#3`);

		const repos = await visibility();
		expect(repos.filter((repo) => repo.is_private && repo.visible).map((repo) => repo.full_name)).toEqual([SECRET]);
	});

	test("next_before walks every date exactly once, newest first", async () => {
		await set_repo(ALPHA, true, true);
		await set_repo(BETA, true, true);
		const full = await timeline();
		const all_dates = full.data.groups.map((group) => group.date);
		expect(all_dates.length).toBeGreaterThan(3);
		expect(all_dates.every((date, index) => index === 0 || all_dates[index - 1] > date)).toBe(true);

		const walked: string[] = [];
		let before: string | undefined;
		for (let page = 0; page <= all_dates.length; page++) {
			const response = await timeline({ limit: 1, before });
			walked.push(...response.data.groups.map((group) => group.date));
			if (!response.meta.has_more) {
				expect(response.meta.next_before).toBeNull();
				break;
			}
			expect(response.meta.next_before).toBe(response.data.groups.at(-1)?.date ?? null);
			before = response.meta.next_before ?? undefined;
		}
		expect(walked).toEqual(all_dates);

		const since = all_dates[2] ?? "";
		const bounded = await timeline({ since });
		expect(bounded.data.groups.map((group) => group.date)).toEqual(all_dates.filter((date) => date >= since));
	});

	test("a legacy exclude rule hides the repo over its include rule", async () => {
		const filter = unwrap(
			"add exclude filter",
			await m.client.media.profiles.filters.add(state.profile_id, {
				account_id: state.account_id,
				filter_type: "exclude",
				filter_key: "repo",
				filter_value: ALPHA,
			}),
		);
		expect(repos_in(await timeline())).not.toContain(ALPHA);
		expect(repo_entry(await visibility(), ALPHA)).toMatchObject({
			visible: false,
			commits: { visible: 0 },
			pull_requests: { visible: 0 },
		});

		unwrap("remove exclude filter", await m.client.media.profiles.filters.remove(state.profile_id, filter.id));
		expect(repos_in(await timeline())).toContain(ALPHA);
	});

	test("hiding a repo removes it from the timeline and the listing", async () => {
		await set_repo(BETA, false, false);
		expect(repos_in(await timeline())).not.toContain(BETA);
		expect(repo_entry(await visibility(), BETA)).toMatchObject({
			visible: false,
			commits: { visible: 0, enabled: false },
			pull_requests: { visible: 0, enabled: false },
		});
	});

	test("deleting the connection empties the timeline", async () => {
		unwrap("delete connection", await m.client.media.connections.delete(state.account_id));
		expect((await timeline()).data.groups).toEqual([]);
		expect(await visibility()).toEqual([]);
	});
});
