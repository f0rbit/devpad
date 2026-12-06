/**
 * External deploy timeout (#155) on the REAL Durable Object alarm: every
 * entry into `deploying` arms an alarm for `external_target.timeout_ms`;
 * firing while still `deploying` parks the run in `unconfirmed` (+ a
 * `timed_out` stage event). `unconfirmed` is non-terminal — a late CI
 * report resumes exactly as from `deploying`.
 *
 * Miniflare fires DO alarms on the wall clock, so the package's timeout is
 * short and the wait is bounded (the only polled transition in these suites).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { WorkerdHandle } from "../../../../tests/runtime/workerd";
import {
	SHA_A,
	boot_orchestrator,
	create_external_package,
	dispose_orchestrator,
	get_run,
	ingest,
	run_events,
	seed_user,
	start_run,
	vault_calls,
	wait_for_status,
} from "./orchestrator";

const OWNER = "user_timeout_owner";
const SHORT_PACKAGE = "pipeline-package_short_timeout";
const LONG_PACKAGE = "pipeline-package_long_timeout";
const TIMEOUT_MS = 1_000;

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
	await create_external_package(handle, { id: SHORT_PACKAGE, owner_id: OWNER, timeout_ms: TIMEOUT_MS });
	await create_external_package(handle, { id: LONG_PACKAGE, owner_id: OWNER });
}, 60_000);

afterAll(async () => {
	await dispose_orchestrator(handle);
});

describe("external deploy timeout alarm (workerd)", () => {
	test("CI never reports → alarm parks the run in unconfirmed; a late report resumes it", async () => {
		const h = orchestrator();
		const run_id = await start_run(h, SHORT_PACKAGE);
		expect((await get_run(h, run_id)).status).toBe("deploying");

		const parked = await wait_for_status(h, run_id, "unconfirmed", TIMEOUT_MS + 9_000);
		expect(parked.status).toBe("unconfirmed");
		expect(parked.current_stage).toBe("staging");
		const timed_out = (await run_events(h, run_id)).filter((e) => e.kind === "timed_out");
		expect(timed_out).toHaveLength(1);
		expect(timed_out[0]?.payload).toMatchObject({ stage: "staging", sha: SHA_A });

		const late = await ingest(h, run_id, { stage_name: "staging", kind: "deploy_completed", sha: SHA_A });
		expect(late.value.tick).toBe("applied");
		expect((await get_run(h, run_id)).status).toBe("awaiting_approval");
	}, 30_000);

	test("a run CI reports on in time is never parked", async () => {
		const h = orchestrator();
		const run_id = await start_run(h, LONG_PACKAGE);
		const staged = await ingest(h, run_id, { stage_name: "staging", kind: "deploy_completed", sha: SHA_A });
		expect(staged.value.tick).toBe("applied");
		expect((await get_run(h, run_id)).status).toBe("awaiting_approval");
		expect((await run_events(h, run_id)).filter((e) => e.kind === "timed_out")).toEqual([]);
	}, 30_000);

	test("the armed alarm firing during a manual-gate wait does not park the run", async () => {
		const h = orchestrator();
		const run_id = await start_run(h, SHORT_PACKAGE);
		const staged = await ingest(h, run_id, { stage_name: "staging", kind: "deploy_completed", sha: SHA_A });
		expect(staged.value.tick).toBe("applied");
		// The staging-entry alarm is still armed; let it fire mid-gate-wait.
		await Bun.sleep(TIMEOUT_MS + 1_000);
		expect((await get_run(h, run_id)).status).toBe("awaiting_approval");
		expect((await run_events(h, run_id)).filter((e) => e.kind === "timed_out")).toEqual([]);
	}, 30_000);

	test("the fake vault saw no contract violations across the whole suite", async () => {
		const violations = (await vault_calls(orchestrator())).filter((c) => c.violation !== null);
		expect(violations).toEqual([]);
	});
});
