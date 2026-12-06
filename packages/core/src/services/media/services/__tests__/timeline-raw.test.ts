import { describe, expect, test } from "bun:test";
import { create_memory_backend } from "@f0rbit/corpus";
import {
	createFakeGitHub,
	createTestDb,
	devpadFactory,
	loadAccount,
	makeCtx,
	reset_at_epoch,
	seedPlatformAccount,
	seedProfile,
} from "../../__tests__/github-fake";
import { processAccount } from "../../sync";
import { timelineService } from "../timeline";

const setup = async () => {
	const db = createTestDb();
	const backend = create_memory_backend();
	const fake = createFakeGitHub({
		username: "testuser",
		repos: [],
		rate_limit: { limit: 5000, start_remaining: 4990, reset_at: reset_at_epoch() },
	});
	await seedProfile(db, "prof_owner", "user_owner");
	await seedProfile(db, "prof_other", "user_other");
	await seedPlatformAccount(db, { id: "dp_owner", profile_id: "prof_owner", platform: "devpad" });
	const ctx = makeCtx(db, backend, fake.provider, devpadFactory());
	const synced = await processAccount(ctx, await loadAccount(db, "dp_owner", "user_owner"));
	if (!synced.ok) throw new Error("devpad seed sync failed");
	return ctx;
};

describe("timelineService.getRaw ownership (IDOR)", () => {
	test("the owner reads their own account's raw snapshot", async () => {
		const ctx = await setup();
		const result = await timelineService.getRaw(ctx, "user_owner", "devpad", "dp_owner");
		expect(result.ok).toBe(true);
	});

	test("another user's account returns not_found", async () => {
		const ctx = await setup();
		const result = await timelineService.getRaw(ctx, "user_other", "devpad", "dp_owner");
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.kind).toBe("not_found");
	});

	test("a platform that doesn't match the account returns not_found", async () => {
		const ctx = await setup();
		const result = await timelineService.getRaw(ctx, "user_owner", "github", "dp_owner");
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.kind).toBe("not_found");
	});

	test("an unknown account returns not_found", async () => {
		const ctx = await setup();
		const result = await timelineService.getRaw(ctx, "user_owner", "devpad", "missing");
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.kind).toBe("not_found");
	});
});
