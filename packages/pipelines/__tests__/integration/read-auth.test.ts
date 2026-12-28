/** Who may read what: the admin bearer everything, a CI session its own package, nobody else anything. */

import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { get_json, post_json, seed_package, test_admin_headers } from "./helpers";
import { bearer, setup } from "./operator-harness";

const OWN = "chamber";
const OTHER = "groundwork";

const id_rows = z.array(z.object({ id: z.string() }).passthrough());
const run_rows = z.array(z.object({ package_id: z.string() }).passthrough());

const build = async () => {
	const h = await setup();
	for (const name of [OWN, OTHER]) {
		await seed_package(h.db, "user_test", {
			id: name,
			name,
			repo_url: `https://github.com/me/${name}`,
			deploy_mode: "external",
			external_target: {
				repo: `me/${name}`,
				workflow: "deploy.yml",
				ref: "main",
				gate: { type: "manual" },
				timeout_ms: 600_000,
			},
		});
	}
	await h.trust("user_test", "me");

	const start = async (package_id: string) => {
		const run = await post_json<{ run_id: string }>(h.app, "/runs", { package_id, commit_sha: "a".repeat(40) });
		expect(run.status).toBe(200);
		return run.body.value?.run_id ?? "";
	};
	const session = async (package_id?: string) => {
		const minted = await h.exchange(`me/${package_id ?? OWN}`, package_id);
		expect(minted.status).toBe(200);
		return bearer(minted.body.value?.session_token ?? "");
	};
	return { h, own_run: await start(OWN), other_run: await start(OTHER), session };
};

type Setup = Awaited<ReturnType<typeof build>>;

const paths = (run_id: string, package_id: string): string[] => [
	`/runs/${run_id}`,
	`/runs/${run_id}/events`,
	`/runs/${run_id}/dispatches`,
	`/packages/${package_id}`,
	`/grants?package_id=${package_id}`,
	`/runs?package_id=${package_id}`,
];

const every_read = ({ own_run }: Setup): string[] => ["/runs", "/packages", ...paths(own_run, OWN)];

const statuses = async (s: Setup, list: string[], headers: Record<string, string>) =>
	Promise.all(list.map(async (path) => [path, (await get_json(s.h.app, path, headers)).status]));

const all = (list: string[], status: number) => list.map((path) => [path, status]);

describe("read routes", () => {
	test("no credential, or a bad one, gets 401 on every read", async () => {
		const s = await build();
		const list = [...every_read(s), "/runs/pipeline-run_missing", "/packages/missing", "/grants", "/runs?limit=nope"];
		expect(await statuses(s, list, {})).toEqual(all(list, 401));
		expect(await statuses(s, list, bearer("not-a-token"))).toEqual(all(list, 401));
	});

	test("the admin bearer reads every package", async () => {
		const s = await build();
		const list = [...every_read(s), ...paths(s.other_run, OTHER)];
		expect(await statuses(s, list, test_admin_headers())).toEqual(all(list, 200));
		const packages = await get_json(s.h.app, "/packages");
		expect(id_rows.parse(packages.body.value).map((p) => p.id)).toEqual(expect.arrayContaining([OWN, OTHER]));
		const runs = await get_json(s.h.app, "/runs");
		expect(run_rows.parse(runs.body.value)).toHaveLength(2);
	});

	test("a session reads its own package", async () => {
		const s = await build();
		const auth = await s.session(OWN);
		const list = every_read(s);
		expect(await statuses(s, list, auth)).toEqual(all(list, 200));
	});

	test("a session is refused another package's reads", async () => {
		const s = await build();
		const auth = await s.session(OWN);
		const list = paths(s.other_run, OTHER);
		expect(await statuses(s, list, auth)).toEqual(all(list, 403));
	});

	test("unscoped lists hold only the session's package, and `limit` counts only those", async () => {
		const s = await build();
		const auth = await s.session(OWN);
		const packages = await get_json(s.h.app, "/packages", auth);
		expect(id_rows.parse(packages.body.value).map((p) => p.id)).toEqual([OWN]);
		// The other package's run is newer: filtering after the limit would return nothing.
		const runs = await get_json(s.h.app, "/runs?limit=1", auth);
		expect(run_rows.parse(runs.body.value).map((r) => r.package_id)).toEqual([OWN]);
	});

	test("a session minted for no package reads nothing", async () => {
		const s = await build();
		const auth = await s.session();
		expect((await get_json(s.h.app, "/runs", auth)).body.value).toEqual([]);
		expect((await get_json(s.h.app, "/packages", auth)).body.value).toEqual([]);
		expect((await get_json(s.h.app, `/runs/${s.own_run}`, auth)).status).toBe(403);
	});
});
