import { describe, expect, test } from "bun:test";
import { InMemoryDispatcher } from "@devpad/pipeline-fakes";
import { pipeline_approval, pipeline_dispatch, pipeline_grant, pipeline_run } from "@devpad/schema/database/schema";
import type { ExternalTarget } from "@devpad/schema/validation";
import { eq } from "drizzle-orm";
import { list_packages, set_package_archived } from "../../packages.js";
import {
	advance_run,
	apply_external_event,
	approve_stage,
	create_external_run,
	external_plan,
	redispatch,
	tick_deploy_timeout,
} from "../../runs.js";
import { create_test_db, make_deps, seed_dispatch_grant, seed_package, seed_user } from "./helpers.js";

const SHA = "c".repeat(40);
const PKG = "pipeline-package_grant";
const target: ExternalTarget = {
	repo: "acme/my-pkg",
	workflow: "deploy.yml",
	ref: "main",
	timeout_ms: 2_700_000,
	gate: { type: "manual" },
};
const plan = external_plan(target, SHA);
const NOW = "2026-01-01T00:00:00.000Z";

const waiting_run = async () => {
	const db = create_test_db();
	const u = await seed_user(db);
	await seed_package(db, u.id, { id: PKG, name: "grant-pkg", deploy_mode: "external", external_target: target });
	const dispatcher = new InMemoryDispatcher();
	const deps = make_deps(db, { dispatcher });
	const created = await create_external_run(db, { package_id: PKG, commit_sha: SHA, external_target: target });
	if (!created.ok) throw new Error(JSON.stringify(created.error));
	const run_id = created.value.run.id;
	await advance_run(deps, run_id, { kind: "start" }, plan);
	await apply_external_event(deps, run_id, {
		event_kind: "deploy_completed",
		stage_name: "staging",
		payload: { sha: SHA },
	});
	const approve = (decision: "approved" | "denied") =>
		approve_stage(deps, { run_id, stage_name: "production", decision, user_id: u.id }, plan);
	const status = async () => (await db.select().from(pipeline_run).where(eq(pipeline_run.id, run_id))).at(0)?.status;
	const revoke = () => db.delete(pipeline_grant).where(eq(pipeline_grant.package_id, PKG));
	return { db, deps, dispatcher, run_id, user_id: u.id, approve, status, revoke };
};

describe("dispatch grant precheck", () => {
	test("approval without the grant conflicts and writes nothing; deny still works", async () => {
		const h = await waiting_run();
		await h.revoke();

		const approved = await h.approve("approved");
		expect(approved.ok ? null : approved.error).toMatchObject({ kind: "conflict", reason: "dispatch_grant_missing" });
		expect(h.deps.approvals.decisions?.length ?? 0).toBe(0);
		expect(await h.db.select().from(pipeline_approval)).toHaveLength(0);
		expect(await h.db.select().from(pipeline_dispatch)).toHaveLength(0);
		expect(await h.status()).toBe("awaiting_approval");

		expect((await h.approve("denied")).ok).toBe(true);
	});

	test("redispatch without the grant conflicts and leaves the row failed", async () => {
		const h = await waiting_run();
		h.dispatcher.fail_next = "bounced";
		await h.approve("approved");
		await h.revoke();

		const again = await redispatch(h.deps, h.run_id, h.user_id);
		expect(again.ok ? null : again.error).toMatchObject({ reason: "dispatch_grant_missing" });
		expect((await h.db.select().from(pipeline_dispatch)).at(0)?.status).toBe("failed");

		await seed_dispatch_grant(h.db, PKG, target);
		expect((await redispatch(h.deps, h.run_id, h.user_id)).ok).toBe(true);
	});

	test("a failed dispatch never becomes unconfirmed", async () => {
		const h = await waiting_run();
		h.dispatcher.fail_next = "bounced";
		await h.approve("approved");

		expect((await tick_deploy_timeout(h.deps, h.run_id, plan)).ok).toBe(true);
		expect(await h.status()).toBe("deploying");
	});
});

describe("package archiving", () => {
	test("refused while a run is in flight, naming the count", async () => {
		const h = await waiting_run();
		const refused = await set_package_archived(h.db, PKG, true, NOW);
		expect(refused.ok ? null : refused.error).toMatchObject({ reason: "active_runs", count: 1 });
	});

	test("hides the package, is idempotent, blocks new runs and restores", async () => {
		const h = await waiting_run();
		await h.approve("denied");

		const first = await set_package_archived(h.db, PKG, true, NOW);
		const second = await set_package_archived(h.db, PKG, true, "2027-01-01T00:00:00.000Z");
		expect(first.ok && second.ok ? second.value.archived_at : null).toBe(NOW);

		const listed = await list_packages(h.db);
		expect(listed.ok ? listed.value : null).toHaveLength(0);
		const all = await list_packages(h.db, { include_archived: true });
		expect(all.ok ? all.value : null).toHaveLength(1);

		const run = await create_external_run(h.db, { package_id: PKG, commit_sha: SHA, external_target: target });
		expect(run.ok ? null : run.error).toMatchObject({ reason: "package_archived" });

		await set_package_archived(h.db, PKG, false, NOW);
		expect((await create_external_run(h.db, { package_id: PKG, commit_sha: SHA, external_target: target })).ok).toBe(
			true,
		);
	});

	test("unknown package is not_found", async () => {
		const missing = await set_package_archived(create_test_db(), "nope", true, NOW);
		expect(missing.ok ? null : missing.error.kind).toBe("not_found");
	});
});
