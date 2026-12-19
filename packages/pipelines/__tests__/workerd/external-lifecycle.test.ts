/**
 * External deploy mode (#155) end to end in workerd: create → CI staging
 * report → human approve → ONE contract-valid production dispatch through
 * vault → CI production report → `completed`.
 *
 * The ingest tick is the #155 production incident: `ingest_event` once
 * fire-and-forgot the DO tick, the runtime cancelled it when the route
 * returned, and the run stranded in `deploying`. Here the real Workers
 * runtime owns the request lifetime, so the run's status is read
 * IMMEDIATELY after each ingest response — no polling — and a
 * `void deps.do.fetch(...)` regression fails this suite.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { WorkerdHandle } from "../../../../tests/runtime/workerd";
import { z } from "zod";
import {
	SHA_A,
	SHA_B,
	approve,
	boot_orchestrator,
	call,
	create_external_package,
	dispatch_ledger,
	dispatches_for,
	FAKE_VAULT,
	dispose_orchestrator,
	get_run,
	ingest,
	run_awaiting_approval,
	run_events,
	seed_user,
	start_run,
	vault_calls,
	wait_for_status,
} from "./orchestrator";

const OWNER = "user_lifecycle_owner";
const APPROVER = "user_lifecycle_approver";
const PACKAGE = "pipeline-package_lifecycle";
const ARM_PACKAGE = "pipeline-package_arm";
const ARM_TIMEOUT_MS = 1_000;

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
	await create_external_package(handle, { id: ARM_PACKAGE, owner_id: OWNER, timeout_ms: ARM_TIMEOUT_MS });
}, 60_000);

afterAll(async () => {
	await dispose_orchestrator(handle);
});

describe("external run lifecycle (workerd)", () => {
	test("create → staging report → approve → one dispatch → production report → completed", async () => {
		const h = orchestrator();
		const run_id = await start_run(h, PACKAGE);
		const created = await get_run(h, run_id);
		expect(created.status).toBe("deploying");
		expect(created.current_stage).toBe("staging");
		expect(await dispatches_for(h, run_id)).toEqual([]);

		const staged = await ingest(h, run_id, { stage_name: "staging", kind: "deploy_completed", sha: SHA_A });
		expect(staged.status).toBe(201);
		expect(staged.value.tick).toBe("applied");
		expect((await get_run(h, run_id)).status).toBe("awaiting_approval");

		const approved = await approve(h, run_id, APPROVER);
		expect(approved.status).toBe(200);
		const deploying = await get_run(h, run_id);
		expect(deploying.status).toBe("deploying");
		expect(deploying.current_stage).toBe("production");

		const dispatched = await dispatches_for(h, run_id);
		expect(dispatched).toHaveLength(1);
		expect(dispatched[0]).toMatchObject({
			violation: null,
			ok: true,
			input: {
				repo: "acme/widget",
				workflow: "deploy.yml",
				ref: "main",
				inputs: { stage: "production", sha: SHA_A, run_id },
			},
			identity: { package_id: PACKAGE, environment: "production" },
		});
		const ledger = await dispatch_ledger(h, run_id);
		expect(ledger.dispatches.map((d) => [d.stage_name, d.status, d.requested_by])).toEqual([
			["production", "dispatched", APPROVER],
		]);

		const finished = await ingest(h, run_id, { stage_name: "production", kind: "deploy_completed", sha: SHA_A });
		expect(finished.status).toBe(201);
		expect(finished.value.tick).toBe("applied");
		const completed = await get_run(h, run_id);
		expect(completed.status).toBe("completed");
		expect(completed.finished_at).not.toBeNull();
		expect(await dispatches_for(h, run_id)).toHaveLength(1);
	}, 30_000);

	test("the ingest tick is awaited: wrong sha / informational kinds never advance the run", async () => {
		const h = orchestrator();
		const run_id = await start_run(h, PACKAGE);

		const started = await ingest(h, run_id, { stage_name: "staging", kind: "deploy_started", sha: SHA_A });
		expect(started.value.tick).toBe("skipped:informational");
		const wrong_sha = await ingest(h, run_id, { stage_name: "staging", kind: "deploy_completed", sha: SHA_B });
		expect(wrong_sha.value.tick).toBe("noop:sha_mismatch");
		const wrong_stage = await ingest(h, run_id, { stage_name: "production", kind: "deploy_completed", sha: SHA_A });
		expect(wrong_stage.value.tick).toBe("noop:stage_mismatch");
		expect((await get_run(h, run_id)).status).toBe("deploying");

		// The matching report advances the run inside the request.
		const staged = await ingest(h, run_id, { stage_name: "staging", kind: "deploy_completed", sha: SHA_A });
		expect(staged.value.tick).toBe("applied");
		expect((await get_run(h, run_id)).status).toBe("awaiting_approval");
	}, 30_000);

	test("CI deploy_failed on production → failed (terminal), no further dispatch", async () => {
		const h = orchestrator();
		const run_id = await run_awaiting_approval(h, PACKAGE);
		expect((await approve(h, run_id, APPROVER)).status).toBe(200);

		const failed = await ingest(h, run_id, { stage_name: "production", kind: "deploy_failed", sha: SHA_A });
		expect(failed.value.tick).toBe("applied");
		expect((await get_run(h, run_id)).status).toBe("failed");
		expect(await dispatches_for(h, run_id)).toHaveLength(1);
	}, 30_000);

	// The arm_after funnel (pipeline-supersede plan, finding 2): every
	// advancing handler arms through ONE helper, so the approve path
	// re-arms the deploy-timeout alarm it had when the run was in
	// `deploying`. External gates are `z.literal("manual")`, so
	// `needs_deploy` after a CI event is unreachable today — the
	// reachable contract is asserted behaviourally here (the armed alarm
	// parks the run when CI never reports production); the external-event
	// call site is covered by reading the diff (worker can't read DO
	// storage directly).
	test("the approve handler re-arms the deploy-timeout alarm (CI never reports production → unconfirmed)", async () => {
		const h = orchestrator();
		const run_id = await run_awaiting_approval(h, ARM_PACKAGE);
		const approved = await approve(h, run_id, APPROVER);
		expect(approved.status).toBe(200);
		const deploying = await get_run(h, run_id);
		expect(deploying.status).toBe("deploying");
		expect(deploying.current_stage).toBe("production");

		const parked = await wait_for_status(h, run_id, "unconfirmed", ARM_TIMEOUT_MS + 9_000);
		expect(parked.status).toBe("unconfirmed");
		expect(parked.current_stage).toBe("production");
		const timed_out = (await run_events(h, run_id)).filter((e) => e.kind === "timed_out");
		expect(timed_out).toHaveLength(1);
		expect(timed_out[0]?.payload).toMatchObject({ stage: "production", sha: SHA_A });
	}, 30_000);

	test("GET /ops/exceptions crosses CloudflareVault with a contract-valid call", async () => {
		const h = orchestrator();
		const since = new Date(Date.now() - 60_000).toISOString();
		const reply = await call(h, "GET", `/ops/exceptions?script=devpad-pipelines&since=${encodeURIComponent(since)}`);
		expect(reply.status).toBe(200);
		const observed = (await vault_calls(h)).filter((c) => c.method === "observability_query");
		expect(observed).toHaveLength(1);
		expect(observed[0]).toMatchObject({
			violation: null,
			input: { script: "devpad-pipelines", since },
			identity: { package_id: "devpad", environment: "production" },
		});
	}, 30_000);

	test("negative control: the fake vault's contract check rejects out-of-contract calls", async () => {
		const h = orchestrator();
		const check = async (body: unknown): Promise<string | null> => {
			const reply = await h.fetch_fixture(FAKE_VAULT, "/control/check-dispatch", {
				method: "POST",
				body: JSON.stringify(body),
			});
			expect(reply.status).toBe(200);
			return z.object({ violation: z.string().nullable() }).parse(JSON.parse(reply.body)).violation;
		};
		const valid_input = { repo: "acme/widget", workflow: "deploy.yml", ref: "main", inputs: { stage: "production" } };
		const valid_identity = { package_id: PACKAGE, environment: "production" };

		expect(await check({ input: valid_input, identity: valid_identity })).toBeNull();
		// The check is the entrypoint's: a probe that recorded calls would pollute the ledger.
		expect(await dispatches_for(h, "run_never_created")).toEqual([]);

		const bad_workflow = await check({ input: { ...valid_input, workflow: "deploy.txt" }, identity: valid_identity });
		expect(bad_workflow).toContain("workflow");
		const unknown_key = await check({ input: { ...valid_input, secret: "x" }, identity: valid_identity });
		expect(unknown_key).toContain("secret");
		const bad_identity = await check({ input: valid_input, identity: { package_id: "", environment: "dev" } });
		expect(bad_identity).toContain("package_id");
		expect(bad_identity).toContain("environment");
		// A non-object payload fails at the schema root.
		const bare = await check({ repo: "acme/widget" });
		expect(bare).toContain("<root>");
	}, 30_000);

	test("the fake vault saw no contract violations across the whole suite", async () => {
		const violations = (await vault_calls(orchestrator())).filter((c) => c.violation !== null);
		expect(violations).toEqual([]);
	});
});
