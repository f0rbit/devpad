/**
 * @module pipelines/__tests__/integration/supersede-routes
 *
 * `POST /packages/:id/supersede-stale` — the admin-only ops verb
 * (pipeline-supersede plan). Auth contract mirrors `POST /grants`:
 * admin bearer ok, session JWTs 403, unauthenticated 401, unset gate
 * 503 fail-closed. Dry-run answers the exact set the real run then
 * supersedes; the collapse only ever touches the addressed package.
 *
 * The waiting pile is seeded directly as `awaiting_approval` rows —
 * that is exactly the population this verb exists for (legacy piles no
 * arrival hook will ever collapse, because the arrival hook keeps only
 * one waiter per (package, stage) from here on).
 */

import { describe, expect, test } from "bun:test";
import { pipelines_ok_envelope, pipelines_supersede_stale_wire } from "@devpad/schema/pipelines";
import type { PipelinePackage } from "@devpad/schema";
import type { ResolvedGates, ResolvedRollout } from "@devpad/schema/validation";
import type { Database } from "@devpad/schema/database/types";
import { pipeline_run, pipeline_stage_event } from "@devpad/schema/database/schema";
import { eq, inArray } from "drizzle-orm";
import { build_harness, post_json, seed_package, TEST_SESSION_TOKEN } from "./helpers";

const session_headers = { authorization: `Bearer ${TEST_SESSION_TOKEN}` };
const no_headers = {};

const error_code_of = (body: { ok: boolean; error?: unknown }): string | undefined => {
	const error = body.error as { code?: string } | undefined;
	return error?.code;
};

const STALE_PACKAGE = "pipeline-package_stale";
const OTHER_PACKAGE = "pipeline-package_other";

type SeedRun = {
	id: string;
	package_id: string;
	status?: "awaiting_approval" | "deploying";
	current_stage: string | null;
	created_at: string;
};

const seed_run = async (db: Database, run: SeedRun): Promise<void> => {
	const resolved_rollout: ResolvedRollout = {
		type: "gradual",
		stages: [{ name: "staging", traffic: 100, bake: null }],
	};
	const resolved_gates: ResolvedGates = { "staging→production": { type: "manual" } };
	await db.insert(pipeline_run).values({
		id: run.id,
		package_id: run.package_id,
		shape: "gradual",
		kind: "deploy",
		status: run.status ?? "awaiting_approval",
		current_stage: run.current_stage,
		created_at: run.created_at,
		started_at: run.created_at,
		updated_at: run.created_at,
		resolved_rollout,
		resolved_gates,
	});
};

const run_rows = async (db: Database, ids: string[]) => {
	const rows = await db.select().from(pipeline_run).where(inArray(pipeline_run.id, ids));
	return new Map(rows.map((row) => [row.id, row]));
};

const superseded_events_for = async (db: Database, run_id: string) =>
	db.select().from(pipeline_stage_event).where(eq(pipeline_stage_event.run_id, run_id));

describe("POST /packages/:id/supersede-stale — auth matrix", () => {
	test("unauthenticated request returns 401", async () => {
		const h = await build_harness();
		await seed_package(h.db, h.pkg.owner_id, { id: STALE_PACKAGE, name: "stale-pkg" });
		const res = await post_json(h.app, `/packages/${STALE_PACKAGE}/supersede-stale`, { dry_run: true }, no_headers);
		expect(res.status).toBe(401);
		expect(error_code_of(res.body)).toBe("unauthorized");
	});

	test("session (OIDC CI) identity returns 403 forbidden", async () => {
		const h = await build_harness({
			session: { scope: ["runs:start", "packages:write"], package_ids: [STALE_PACKAGE] },
		});
		await seed_package(h.db, h.pkg.owner_id, { id: STALE_PACKAGE, name: "stale-pkg" });
		const res = await post_json(
			h.app,
			`/packages/${STALE_PACKAGE}/supersede-stale`,
			{ dry_run: true },
			session_headers,
		);
		expect(res.status).toBe(403);
		expect(error_code_of(res.body)).toBe("forbidden");
	});

	test("unset auth gate fails closed with 503 auth_unavailable", async () => {
		const h = await build_harness({ auth: null });
		await seed_package(h.db, h.pkg.owner_id, { id: STALE_PACKAGE, name: "stale-pkg" });
		const res = await post_json(h.app, `/packages/${STALE_PACKAGE}/supersede-stale`, { dry_run: true });
		expect(res.status).toBe(503);
		expect(error_code_of(res.body)).toBe("auth_unavailable");
	});
});

describe("POST /packages/:id/supersede-stale — body + target validation", () => {
	test("missing or non-boolean dry_run returns 400 invalid_body", async () => {
		const h = await build_harness();
		await seed_package(h.db, h.pkg.owner_id, { id: STALE_PACKAGE, name: "stale-pkg" });
		for (const body of [{}, { dry_run: "yes" }]) {
			const res = await post_json(h.app, `/packages/${STALE_PACKAGE}/supersede-stale`, body);
			expect(res.status).toBe(400);
			expect(error_code_of(res.body)).toBe("invalid_body");
		}
	});

	test("unknown package returns 404 not_found", async () => {
		const h = await build_harness();
		const res = await post_json(h.app, "/packages/pipeline-package_missing/supersede-stale", { dry_run: true });
		expect(res.status).toBe(404);
		expect(error_code_of(res.body)).toBe("not_found");
	});
});

describe("POST /packages/:id/supersede-stale — dry run then real", () => {
	test("dry-run and real return identical ids; the collapse is scoped and idempotent", async () => {
		const h = await build_harness();
		const stale_pkg: PipelinePackage = await seed_package(h.db, h.pkg.owner_id, {
			id: STALE_PACKAGE,
			name: "stale-pkg",
		});
		const other_pkg: PipelinePackage = await seed_package(h.db, h.pkg.owner_id, {
			id: OTHER_PACKAGE,
			name: "other-pkg",
		});

		// Two older staging waiters + one newer staging waiter (the
		// survivor), a lone production waiter (its own stage's survivor),
		// another package's waiter, and a deploying run — only the first
		// two may collapse.
		const run_a = "pipeline-run_stale_a";
		const run_b = "pipeline-run_stale_b";
		const run_c = "pipeline-run_stale_c";
		const run_d = "pipeline-run_stale_d";
		const run_other = "pipeline-run_other_a";
		const run_deploying = "pipeline-run_stale_deploying";
		await seed_run(h.db, {
			id: run_a,
			package_id: stale_pkg.id,
			current_stage: "staging",
			created_at: "2026-12-01T00:00:01.000Z",
		});
		await seed_run(h.db, {
			id: run_b,
			package_id: stale_pkg.id,
			current_stage: "staging",
			created_at: "2026-12-01T00:00:02.000Z",
		});
		await seed_run(h.db, {
			id: run_c,
			package_id: stale_pkg.id,
			current_stage: "staging",
			created_at: "2026-12-01T00:00:03.000Z",
		});
		await seed_run(h.db, {
			id: run_d,
			package_id: stale_pkg.id,
			current_stage: "production",
			created_at: "2026-12-01T00:00:04.000Z",
		});
		await seed_run(h.db, {
			id: run_other,
			package_id: other_pkg.id,
			current_stage: "staging",
			created_at: "2026-12-01T00:00:05.000Z",
		});
		await seed_run(h.db, {
			id: run_deploying,
			package_id: stale_pkg.id,
			status: "deploying",
			current_stage: "staging",
			created_at: "2026-12-01T00:00:06.000Z",
		});

		const dry = await post_json(h.app, `/packages/${STALE_PACKAGE}/supersede-stale`, { dry_run: true });
		expect(dry.status).toBe(200);
		const dry_value = pipelines_ok_envelope(pipelines_supersede_stale_wire).parse(dry.body).value;
		expect(dry_value.dry_run).toBe(true);
		expect(dry_value.superseded.map((s) => [s.id, s.superseded_by]).toSorted()).toEqual([
			[run_a, run_c],
			[run_b, run_c],
		]);
		expect(dry_value.superseded.every((s) => s.stage === "staging")).toBe(true);

		// Dry run writes nothing.
		const after_dry = await run_rows(h.db, [run_a, run_b, run_c]);
		expect(after_dry.get(run_a)?.status).toBe("awaiting_approval");
		expect(after_dry.get(run_b)?.status).toBe("awaiting_approval");

		const real = await post_json(h.app, `/packages/${STALE_PACKAGE}/supersede-stale`, { dry_run: false });
		expect(real.status).toBe(200);
		const real_value = pipelines_ok_envelope(pipelines_supersede_stale_wire).parse(real.body).value;
		expect(real_value.dry_run).toBe(false);
		expect(real_value.superseded.map((s) => s.id).toSorted()).toEqual([run_a, run_b].toSorted());

		const after_real = await run_rows(h.db, [run_a, run_b, run_c, run_d, run_other, run_deploying]);
		expect(after_real.get(run_a)?.status).toBe("superseded");
		expect(after_real.get(run_a)?.superseded_by).toBe(run_c);
		expect(after_real.get(run_a)?.finished_at).not.toBeNull();
		expect(after_real.get(run_b)?.status).toBe("superseded");
		expect(after_real.get(run_b)?.superseded_by).toBe(run_c);
		expect(after_real.get(run_c)?.status).toBe("awaiting_approval");
		expect(after_real.get(run_c)?.superseded_by).toBeNull();
		// The production waiter is its own stage's survivor.
		expect(after_real.get(run_d)?.status).toBe("awaiting_approval");
		expect(after_real.get(run_d)?.superseded_by).toBeNull();
		// Another package and a deploying run are untouched.
		expect(after_real.get(run_other)?.status).toBe("awaiting_approval");
		expect(after_real.get(run_deploying)?.status).toBe("deploying");

		// Each collapse records one `superseded` stage event naming the winner.
		for (const id of [run_a, run_b]) {
			const events = await superseded_events_for(h.db, id);
			const superseded = events.filter((e) => e.kind === "superseded");
			expect(superseded).toHaveLength(1);
			expect(superseded[0]?.payload).toMatchObject({ superseded_by: run_c });
		}

		// Idempotent: nothing left to supersede.
		const again = await post_json(h.app, `/packages/${STALE_PACKAGE}/supersede-stale`, { dry_run: true });
		expect(again.status).toBe(200);
		const again_value = pipelines_ok_envelope(pipelines_supersede_stale_wire).parse(again.body).value;
		expect(again_value.superseded).toEqual([]);
	});
});
