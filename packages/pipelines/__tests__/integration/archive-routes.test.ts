import { describe, expect, test } from "bun:test";
import { PipelinesGrantsService } from "../../src/grants-rpc";
import { build_harness, get_json, post_json, seed_package, TEST_OPERATORS } from "./helpers";
import { pipeline_grant } from "@devpad/schema/database/schema";

const PKG = "pipeline-package_archive";

const setup = async () => {
	const h = await build_harness();
	await seed_package(h.db, h.pkg.owner_id, { id: PKG, name: "archive-pkg" });
	return h;
};

const listed_ids = async (h: Awaited<ReturnType<typeof setup>>, query = ""): Promise<string[]> => {
	const reply = await get_json<{ id: string }[]>(h.app, `/packages${query}`);
	return (reply.body.value ?? []).map((p) => p.id);
};

describe("package archive routes", () => {
	test("archive hides from the list, include_archived shows it, unarchive restores", async () => {
		const h = await setup();
		expect((await post_json(h.app, `/packages/${PKG}/archive`, {})).status).toBe(200);
		expect(await listed_ids(h)).not.toContain(PKG);
		expect(await listed_ids(h, "?include_archived=true")).toContain(PKG);
		expect((await post_json(h.app, `/packages/${PKG}/unarchive`, {})).status).toBe(200);
		expect(await listed_ids(h)).toContain(PKG);
	});

	test("unauthenticated archive is 401", async () => {
		const h = await setup();
		expect((await post_json(h.app, `/packages/${PKG}/archive`, {}, {})).status).toBe(401);
	});

	test("an archived package is denied every grant check", async () => {
		const h = await setup();
		await h.db.insert(pipeline_grant).values({
			id: "pipeline-grant_archive",
			package_id: PKG,
			stage_name: "production",
			scope: "anthropic:messages",
			granted_at: new Date().toISOString(),
			auto_approved: true,
		});
		const service = new PipelinesGrantsService(h.db, TEST_OPERATORS);
		const check = async () => {
			const result = await service.check(
				{ package_id: PKG, environment: "production", version_set_id: "vs_v1" },
				"anthropic:messages",
			);
			return result.ok && result.value.granted;
		};
		expect(await check()).toBe(true);
		await post_json(h.app, `/packages/${PKG}/archive`, {});
		expect(await check()).toBe(false);
	});
});
