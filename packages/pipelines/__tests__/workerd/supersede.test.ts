/**
 * Supersede on arrival (pipeline-supersede plan) end to end in workerd:
 * two external runs of the same package reach `awaiting_approval` via
 * real CI staging reports, and the older one is collapsed to
 * `superseded` by the convergent arrival hook — superseding is a
 * cross-run side effect of the arrival, exercised here through the real
 * routes + Durable Object + local D1, not seeded rows.
 *
 * `created_at` is pinned through the D1 handle so the `(created_at, id)`
 * newest tiebreak is deterministic (SQLite CURRENT_TIMESTAMP is
 * second-resolution; two HTTP round-trips can land in the same second).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { WorkerdHandle } from "../../../../tests/runtime/workerd";
import {
	SHA_A,
	SHA_B,
	approve,
	boot_orchestrator,
	create_external_package,
	dispatch_ledger,
	dispatches_for,
	dispose_orchestrator,
	get_run,
	ingest,
	run_awaiting_approval,
	run_events,
	seed_user,
	start_run,
	vault_calls,
} from "./orchestrator";

const OWNER = "user_supersede_owner";
const APPROVER = "user_supersede_approver";
const PACKAGE = "pipeline-package_supersede";

let handle: WorkerdHandle | null = null;

const orchestrator = (): WorkerdHandle => {
	if (handle === null) throw new Error("orchestrator failed to boot (see beforeAll)");
	return handle;
};

const set_created_at = async (h: WorkerdHandle, run_id: string, created_at: string): Promise<void> => {
	await h.d1
		.prepare("UPDATE pipeline_run SET created_at = ?, started_at = ?, updated_at = ? WHERE id = ?")
		.bind(created_at, created_at, created_at, run_id)
		.run();
};

/** Drive a second run into `awaiting_approval` so the first one collapses. */
const supersede_run = async (
	h: WorkerdHandle,
	run_old: string,
	sha_old: string,
	run_new: string,
	sha_new: string,
): Promise<void> => {
	await set_created_at(h, run_old, "2026-12-19T00:00:01.000Z");
	await set_created_at(h, run_new, "2026-12-19T00:00:02.000Z");
	const staged_new = await ingest(h, run_new, { stage_name: "staging", kind: "deploy_completed", sha: sha_new });
	expect(staged_new.value.tick).toBe("applied");
	expect((await get_run(h, run_new)).status).toBe("awaiting_approval");
	expect((await get_run(h, run_old)).status).toBe("superseded");
};

beforeAll(async () => {
	const started = await boot_orchestrator();
	expect(started.ok ? null : started.error).toBeNull();
	if (!started.ok) return;
	handle = started.value;
	await seed_user(handle, OWNER);
	await seed_user(handle, APPROVER);
	await create_external_package(handle, { id: PACKAGE, owner_id: OWNER });
}, 60_000);

afterAll(async () => {
	await dispose_orchestrator(handle);
});

describe("supersede on arrival (workerd)", () => {
	test("two external runs reaching awaiting_approval leave the older one superseded; a deploying run is untouched", async () => {
		const h = orchestrator();
		const run_old = await start_run(h, PACKAGE, SHA_A);
		const run_new = await start_run(h, PACKAGE, SHA_B);

		// The older run arrives while the newer one is still deploying —
		// the waiting set holds only the arrival, so nothing is superseded.
		const staged_old = await ingest(h, run_old, { stage_name: "staging", kind: "deploy_completed", sha: SHA_A });
		expect(staged_old.value.tick).toBe("applied");
		expect((await get_run(h, run_old)).status).toBe("awaiting_approval");

		// The newer run arrives and converges the pile: keep newest.
		await supersede_run(h, run_old, SHA_A, run_new, SHA_B);

		const old_row = await get_run(h, run_old);
		expect(old_row.status).toBe("superseded");
		expect(old_row.superseded_by).toBe(run_new);
		expect(old_row.finished_at).not.toBeNull();
		const superseded_events = (await run_events(h, run_old)).filter((e) => e.kind === "superseded");
		expect(superseded_events).toHaveLength(1);
		expect(superseded_events[0]?.payload).toMatchObject({ superseded_by: run_new });

		// A run still deploying for the same package is untouched.
		const run_deploying = await start_run(h, PACKAGE, SHA_A);
		const deploying_row = await get_run(h, run_deploying);
		expect(deploying_row.status).toBe("deploying");
		expect(deploying_row.superseded_by).toBeNull();
	}, 30_000);

	test("approving a superseded run answers 409 with no approval and no dispatch", async () => {
		const h = orchestrator();
		const run_old = await run_awaiting_approval(h, PACKAGE);
		const run_new = await start_run(h, PACKAGE, SHA_B);
		await supersede_run(h, run_old, SHA_A, run_new, SHA_B);

		const denied = await approve(h, run_old, APPROVER);
		expect(denied.status).toBe(409);

		// The pre-check runs BEFORE the approval row is written — a
		// superseded run never records a human decision.
		const approvals = await h.d1
			.prepare("SELECT COUNT(*) AS n FROM pipeline_approval WHERE run_id = ?")
			.bind(run_old)
			.first<{ n: number }>();
		expect(approvals?.n ?? 0).toBe(0);

		// …and no production dispatch can ever fire for the dead run.
		expect(await dispatches_for(h, run_old)).toEqual([]);
		expect((await dispatch_ledger(h, run_old)).dispatches).toEqual([]);
		expect((await get_run(h, run_old)).status).toBe("superseded");
	}, 30_000);

	test("a later CI event for a superseded run is a typed no-op", async () => {
		const h = orchestrator();
		const run_old = await run_awaiting_approval(h, PACKAGE);
		const run_new = await start_run(h, PACKAGE, SHA_B);
		await supersede_run(h, run_old, SHA_A, run_new, SHA_B);

		const late = await ingest(h, run_old, { stage_name: "staging", kind: "deploy_completed", sha: SHA_A });
		expect(late.status).toBe(201);
		// Terminal runs are no-ops; the ingest reports the tick instead of
		// advancing anything.
		expect(late.value.tick).toBe("noop:orchestrated_run");
		expect((await get_run(h, run_old)).status).toBe("superseded");
	}, 30_000);

	test("the fake vault saw no contract violations across the whole suite", async () => {
		const violations = (await vault_calls(orchestrator())).filter((c) => c.violation !== null);
		expect(violations).toEqual([]);
	});
});
