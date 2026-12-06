/**
 * Approval FK paths on real D1 (FKs enforced, as in production).
 * `pipeline_approval.decided_by` references `user.id`: an approve whose
 * `X-Devpad-Actor` isn't a real user must fail as a TYPED error (no hang,
 * no 2xx), leave the run waiting at its gate, and never reach vault — the
 * #155 production failure was exactly this class (a sentinel `decided_by`
 * that passed bun:sqlite and 500'd on D1).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { WorkerdHandle } from "../../../../tests/runtime/workerd";
import {
	approve,
	boot_orchestrator,
	call,
	create_external_package,
	dispatches_for,
	dispose_orchestrator,
	error_of,
	get_run,
	human_headers,
	run_awaiting_approval,
	seed_user,
	vault_calls,
} from "./orchestrator";

const OWNER = "user_fk_owner";
const APPROVER = "user_fk_approver";
const PACKAGE = "pipeline-package_fk";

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

const approval_rows = async (h: WorkerdHandle, run_id: string): Promise<number> => {
	const row = await h.d1
		.prepare("SELECT COUNT(*) AS n FROM pipeline_approval WHERE run_id = ? AND decision IS NOT NULL")
		.bind(run_id)
		.first<{ n: number }>();
	return row?.n ?? -1;
};

describe("approval FK paths (workerd, real D1)", () => {
	for (const ghost of ["user_does_not_exist", "system", "system:auto-approve"]) {
		test(`actor ${JSON.stringify(ghost)} is not a user → typed FK error, run still gated, no dispatch`, async () => {
			const h = orchestrator();
			const run_id = await run_awaiting_approval(h, PACKAGE);

			const reply = await approve(h, run_id, ghost);
			expect(reply.status).toBeGreaterThanOrEqual(400);
			const error = error_of(reply);
			expect(error.code).toBe("store_error");
			expect(error.message).toContain("FOREIGN KEY constraint failed");

			const run = await get_run(h, run_id);
			expect(run.status).toBe("awaiting_approval");
			expect(await approval_rows(h, run_id)).toBe(0);
			expect(await dispatches_for(h, run_id)).toEqual([]);

			// The gate is still decidable by a real human afterwards.
			expect((await approve(h, run_id, APPROVER)).status).toBe(200);
			expect((await get_run(h, run_id)).status).toBe("deploying");
			expect(await approval_rows(h, run_id)).toBe(1);
			expect(await dispatches_for(h, run_id)).toHaveLength(1);
		}, 30_000);
	}

	test("a deny by a non-user fails the same way; a real user's deny fails the run", async () => {
		const h = orchestrator();
		const run_id = await run_awaiting_approval(h, PACKAGE);
		const deny = (actor: string) =>
			call(h, "POST", `/runs/${run_id}/approve`, {
				body: { stage_name: "production", decision: "denied", reason: "not today" },
				headers: human_headers(actor),
			});

		const ghost = await deny("user_does_not_exist");
		expect(error_of(ghost).message).toContain("FOREIGN KEY constraint failed");
		expect((await get_run(h, run_id)).status).toBe("awaiting_approval");

		expect((await deny(APPROVER)).status).toBe(200);
		expect((await get_run(h, run_id)).status).toBe("failed");
		expect(await dispatches_for(h, run_id)).toEqual([]);
	}, 30_000);

	test("an api-channel actor can never approve (human-only), regardless of FK validity", async () => {
		const h = orchestrator();
		const run_id = await run_awaiting_approval(h, PACKAGE);
		const reply = await call(h, "POST", `/runs/${run_id}/approve`, {
			body: { stage_name: "production", decision: "approved" },
			headers: { ...human_headers(APPROVER), "x-devpad-actor-channel": "api" },
		});
		expect(reply.status).toBe(403);
		expect(error_of(reply).code).toBe("human_approval_required");
		expect((await get_run(h, run_id)).status).toBe("awaiting_approval");
	}, 30_000);

	test("the fake vault saw no contract violations across the whole suite", async () => {
		const violations = (await vault_calls(orchestrator())).filter((c) => c.violation !== null);
		expect(violations).toEqual([]);
	});
});
