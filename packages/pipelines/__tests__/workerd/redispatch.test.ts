/**
 * At-most-once production dispatch (#155) through the real DO + D1
 * `pipeline_dispatch` unique key + the contract-validating fake vault.
 *
 * A failed vault dispatch leaves the run `deploying` with a `failed`
 * ledger row; a human redispatch flips it `failed → claimed` through a
 * guarded UPDATE and dispatches exactly once. Racing redispatches and any
 * later redispatch conflict — vault sees exactly one successful call.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { WorkerdHandle } from "../../../../tests/runtime/workerd";
import {
	approve,
	boot_orchestrator,
	call,
	create_external_package,
	dispatch_ledger,
	dispatches_for,
	dispose_orchestrator,
	error_of,
	fail_next_dispatch,
	get_run,
	redispatch,
	run_awaiting_approval,
	seed_user,
	vault_calls,
} from "./orchestrator";

const OWNER = "user_redispatch_owner";
const APPROVER = "user_redispatch_approver";
const PACKAGE = "pipeline-package_redispatch";

let handle: WorkerdHandle | null = null;

const orchestrator = (): WorkerdHandle => {
	if (handle === null) throw new Error("orchestrator failed to boot (see beforeAll)");
	return handle;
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

/** Approve while vault bounces the dispatch: run stays deploying, ledger row `failed`. */
const run_with_failed_dispatch = async (h: WorkerdHandle): Promise<string> => {
	const run_id = await run_awaiting_approval(h, PACKAGE);
	await fail_next_dispatch(h);
	expect((await approve(h, run_id, APPROVER)).status).toBe(200);
	const run = await get_run(h, run_id);
	expect(run.status).toBe("deploying");
	expect(run.current_stage).toBe("production");
	const ledger = await dispatch_ledger(h, run_id);
	expect(ledger.dispatches.map((d) => d.status)).toEqual(["failed"]);
	expect(ledger.dispatches[0]?.error).not.toBeNull();
	expect((await dispatches_for(h, run_id)).map((c) => c.ok)).toEqual([false]);
	return run_id;
};

describe("redispatch is at-most-once (workerd)", () => {
	test("failed dispatch → one redispatch succeeds; a second redispatch conflicts", async () => {
		const h = orchestrator();
		const run_id = await run_with_failed_dispatch(h);

		const first = await redispatch(h, run_id, APPROVER);
		expect(first.status).toBe(200);
		expect((await dispatch_ledger(h, run_id)).dispatches.map((d) => d.status)).toEqual(["dispatched"]);
		expect((await dispatches_for(h, run_id)).map((c) => c.ok)).toEqual([false, true]);

		const second = await redispatch(h, run_id, APPROVER);
		expect(second.status).toBe(409);
		expect(error_of(second).code).toBe("conflict");
		expect((await dispatches_for(h, run_id)).map((c) => c.ok)).toEqual([false, true]);
		expect((await get_run(h, run_id)).status).toBe("deploying");
	}, 30_000);

	test("racing redispatches: exactly one wins, vault sees exactly one successful dispatch", async () => {
		const h = orchestrator();
		const run_id = await run_with_failed_dispatch(h);

		const replies = await Promise.all([
			redispatch(h, run_id, APPROVER),
			redispatch(h, run_id, APPROVER),
			redispatch(h, run_id, APPROVER),
		]);
		expect(replies.map((r) => r.status).toSorted()).toEqual([200, 409, 409]);
		expect((await dispatches_for(h, run_id)).map((c) => c.ok)).toEqual([false, true]);
		expect((await dispatch_ledger(h, run_id)).dispatches.map((d) => d.status)).toEqual(["dispatched"]);
	}, 30_000);

	test("a run whose dispatch succeeded cannot be redispatched", async () => {
		const h = orchestrator();
		const run_id = await run_awaiting_approval(h, PACKAGE);
		expect((await approve(h, run_id, APPROVER)).status).toBe(200);
		const reply = await redispatch(h, run_id, APPROVER);
		expect(reply.status).toBe(409);
		expect((await dispatches_for(h, run_id)).map((c) => c.ok)).toEqual([true]);
	}, 30_000);

	test("redispatch is human-only: the admin bearer without actor headers is refused", async () => {
		const h = orchestrator();
		const run_id = await run_with_failed_dispatch(h);
		const reply = await call(h, "POST", `/runs/${run_id}/redispatch`, { body: {} });
		expect(reply.status).toBe(403);
		expect(error_of(reply).code).toBe("human_approval_required");
		expect((await dispatch_ledger(h, run_id)).dispatches.map((d) => d.status)).toEqual(["failed"]);
	}, 30_000);

	test("the fake vault saw no contract violations across the whole suite", async () => {
		const violations = (await vault_calls(orchestrator())).filter((c) => c.violation !== null);
		expect(violations).toEqual([]);
	});
});
