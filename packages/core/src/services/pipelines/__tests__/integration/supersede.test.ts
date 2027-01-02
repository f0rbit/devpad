/**
 * @module core/services/pipelines/__tests__/integration/supersede
 *
 * Convergent supersede coverage (pipeline-supersede plan, Task 1.2).
 * Substrate: bun:sqlite with FKs ON via `create_test_db`.
 *
 * Reserved id range: packages `pipeline-package-sup-*`, runs `run-sup-*`
 * — every assertion reads only rows this file seeded.
 *
 * The supersede statement keeps only the newest `awaiting_approval`
 * deploy run per (package, current_stage), decided by `(created_at,
 * id)`. The newest is computed INSIDE the UPDATE (correlated subquery),
 * so one statement is the whole invariant.
 */

import { beforeEach, describe, expect, test } from "bun:test";
import { extendTemplate, type PipelineTemplate } from "@devpad/pipeline-templates";
import type { ExternalTarget, PipelineRun, RunStatus } from "@devpad/schema";
import { pipeline_dispatch, pipeline_run, pipeline_stage_event } from "@devpad/schema/database/schema";
import type { Database } from "@devpad/schema/database/types";
import type { VersionSetManifest } from "@f0rbit/corpus";
import { eq } from "drizzle-orm";
import {
	advance_run,
	approve_stage,
	apply_external_event,
	create_external_run,
	create_run,
	update_run_state,
} from "../../runs.js";
import { supersede_stale, supersede_waiting } from "../../supersede.js";
import type { ApprovalStore, Decision } from "../../gates/index.js";
import type { ResolvedPlan } from "../../state-machine.js";
import {
	create_test_db,
	make_deps,
	seed_package,
	seed_script_version,
	seed_user,
	script_name_for,
	type TestDeps,
} from "./helpers.js";

// ─── Reserved id range + fixtures ───────────────────────────────────

const PKG = "pipeline-package-sup-a";
const PKG_OTHER = "pipeline-package-sup-b";

const T0 = "2026-06-01T00:00:00.000Z";
const T1 = "2026-06-01T01:00:00.000Z";
const T2 = "2026-06-01T02:00:00.000Z";
const T3 = "2026-06-01T03:00:00.000Z";
// Compared with rows stamped by the real clock, so no date this suite can reach.
const T_FAR = "9999-01-01T00:00:00.000Z";
const NOW = "2026-06-02T00:00:00.000Z";

const COMMIT_A = "a".repeat(40);

const external_target_fixture: ExternalTarget = {
	repo: "acme/sup-pkg",
	workflow: "deploy.yml",
	ref: "main",
	timeout_ms: 2_700_000,
	gate: { type: "manual" },
};

const default_manifest: VersionSetManifest = {
	package: "sup-pkg",
	git_sha: "abc123",
	created_at: T0,
	builds: {
		worker: {
			artifact_ref: "r2://worker/v1",
			size_bytes: 1024,
			compatibility_date: "2025-01-01",
		},
	},
	migrations: { do_migrations: [] },
	env_manifest_ref: "r2://env/v1",
	infra_plan_ref: "r2://infra/v1",
};

type SeedRunOpts = {
	id: string;
	package_id?: string;
	kind?: "deploy" | "rollback";
	status: RunStatus;
	stage?: string | null;
	created_at: string;
	version_set_id?: string | null;
	commit_sha?: string | null;
};

async function seed_run(db: Database, opts: SeedRunOpts): Promise<string> {
	await db.insert(pipeline_run).values({
		id: opts.id,
		package_id: opts.package_id ?? PKG,
		version_set_id: opts.version_set_id === undefined ? `vs_${opts.id}` : opts.version_set_id,
		commit_sha: opts.commit_sha ?? null,
		shape: "gradual",
		kind: opts.kind ?? "deploy",
		status: opts.status,
		current_stage: opts.stage === undefined ? "staging" : opts.stage,
		resolved_rollout: { type: "atomic" } as never,
		resolved_gates: { "staging→atomic-prod": { type: "manual" } } as never,
		forced_atomic_reason: null,
		started_at: opts.created_at,
		finished_at: null,
		created_at: opts.created_at,
		updated_at: opts.created_at,
		created_by: "api",
		modified_by: "api",
		protected: false,
		deleted: false,
	} as never);
	return opts.id;
}

const all_runs = async (db: Database, package_id: string = PKG): Promise<PipelineRun[]> =>
	db.select().from(pipeline_run).where(eq(pipeline_run.package_id, package_id));

const run_row = async (db: Database, id: string): Promise<PipelineRun> => {
	const rows = await db.select().from(pipeline_run).where(eq(pipeline_run.id, id));
	return rows[0]!;
};

const events_for = async (db: Database, run_id: string) =>
	db.select().from(pipeline_stage_event).where(eq(pipeline_stage_event.run_id, run_id));

const dispatches_for = async (db: Database, run_id: string) =>
	db.select().from(pipeline_dispatch).where(eq(pipeline_dispatch.run_id, run_id));

const setup = async (): Promise<Database> => {
	const db = create_test_db();
	const u = await seed_user(db, "user_sup");
	await seed_package(db, u.id, { id: PKG, name: "sup-pkg" });
	await seed_package(db, u.id, { id: PKG_OTHER, name: "sup-other" });
	return db;
};

// ─── supersede_waiting: the convergent statement ────────────────────

describe("supersede_waiting — convergent keep-newest", () => {
	let db: Database;

	beforeEach(async () => {
		db = await setup();
	});

	test("3 waiting runs leave 1 waiter; losers carry superseded_by + finished_at and a stage event", async () => {
		await seed_run(db, { id: "run-sup-w1", status: "awaiting_approval", created_at: T1 });
		await seed_run(db, { id: "run-sup-w2", status: "awaiting_approval", created_at: T2 });
		await seed_run(db, {
			id: "run-sup-newest",
			status: "awaiting_approval",
			created_at: T3,
			version_set_id: "vs_winner",
		});

		const result = await supersede_waiting(db, { package_id: PKG, stage: "staging", now: NOW });
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		const ids = result.value.map((r) => r.id).toSorted();
		expect(ids).toEqual(["run-sup-w1", "run-sup-w2"]);
		expect(result.value.every((r) => r.superseded_by === "run-sup-newest")).toBe(true);
		expect(result.value.every((r) => r.stage === "staging")).toBe(true);

		const w1 = await run_row(db, "run-sup-w1");
		expect(w1.status).toBe("superseded");
		expect(w1.superseded_by).toBe("run-sup-newest");
		expect(w1.finished_at).toBe(NOW);

		const newest = await run_row(db, "run-sup-newest");
		expect(newest.status).toBe("awaiting_approval");
		expect(newest.superseded_by).toBeNull();
		expect(newest.finished_at).toBeNull();

		const w1_events = await events_for(db, "run-sup-w1");
		expect(w1_events).toHaveLength(1);
		expect(w1_events[0]!.kind).toBe("superseded");
		expect(w1_events[0]!.stage_name).toBe("staging");
		expect(w1_events[0]!.payload).toEqual({ superseded_by: "run-sup-newest", by_target: "vs_winner" });
		const newest_events = await events_for(db, "run-sup-newest");
		expect(newest_events).toHaveLength(0);
	});

	test("no supersede across packages, stages or kinds; rollbacks and non-waiting states untouched", async () => {
		await seed_run(db, { id: "run-sup-in-scope", status: "awaiting_approval", created_at: T1 });
		await seed_run(db, { id: "run-sup-newest", status: "awaiting_approval", created_at: T2 });
		// Off-scope: other package, other stage, rollback kind, non-waiting statuses.
		await seed_run(db, { id: "run-sup-other-pkg", package_id: PKG_OTHER, status: "awaiting_approval", created_at: T1 });
		await seed_run(db, { id: "run-sup-other-stage", status: "awaiting_approval", stage: "production", created_at: T1 });
		await seed_run(db, { id: "run-sup-rollback", kind: "rollback", status: "awaiting_approval", created_at: T1 });
		await seed_run(db, { id: "run-sup-done", status: "completed", created_at: T1 });
		await seed_run(db, { id: "run-sup-deploying", status: "deploying", created_at: T1 });
		await seed_run(db, { id: "run-sup-unconfirmed", status: "unconfirmed", created_at: T1 });
		await seed_run(db, { id: "run-sup-baking", status: "baking", stage: "onebox", created_at: T1 });

		const result = await supersede_waiting(db, { package_id: PKG, stage: "staging", now: NOW });
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.map((r) => r.id)).toEqual(["run-sup-in-scope"]);

		for (const id of [
			"run-sup-other-pkg",
			"run-sup-other-stage",
			"run-sup-rollback",
			"run-sup-done",
			"run-sup-deploying",
			"run-sup-unconfirmed",
			"run-sup-baking",
		]) {
			const row = await run_row(db, id);
			expect(row.status).not.toBe("superseded");
			expect(row.superseded_by).toBeNull();
			expect(await events_for(db, id)).toHaveLength(0);
		}
	});

	test("an older run arriving after a newer one supersedes itself (convergent, not supersede-older-than-me)", async () => {
		await seed_run(db, { id: "run-sup-newer", status: "awaiting_approval", created_at: T2 });
		await seed_run(db, { id: "run-sup-older", status: "awaiting_approval", created_at: T1 });

		const result = await supersede_waiting(db, { package_id: PKG, stage: "staging", now: NOW });
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value).toEqual([{ id: "run-sup-older", stage: "staging", superseded_by: "run-sup-newer" }]);

		const newer = await run_row(db, "run-sup-newer");
		expect(newer.status).toBe("awaiting_approval");
		const older = await run_row(db, "run-sup-older");
		expect(older.status).toBe("superseded");
		expect(older.superseded_by).toBe("run-sup-newer");
	});

	test("running it twice is a no-op", async () => {
		await seed_run(db, { id: "run-sup-a", status: "awaiting_approval", created_at: T1 });
		await seed_run(db, { id: "run-sup-b", status: "awaiting_approval", created_at: T2 });

		const first = await supersede_waiting(db, { package_id: PKG, stage: "staging", now: NOW });
		expect(first.ok).toBe(true);
		if (!first.ok) return;
		expect(first.value).toHaveLength(1);

		const second = await supersede_waiting(db, { package_id: PKG, stage: "staging", now: NOW });
		expect(second.ok).toBe(true);
		if (!second.ok) return;
		expect(second.value).toEqual([]);
		expect((await run_row(db, "run-sup-b")).status).toBe("awaiting_approval");
	});

	test("covers orchestrated and external runs; by_target is the winner's sha or version-set id", async () => {
		// External loser (sha target), orchestrated winner (version-set target).
		await seed_run(db, {
			id: "run-sup-ext",
			status: "awaiting_approval",
			created_at: T1,
			version_set_id: null,
			commit_sha: COMMIT_A,
		});
		await seed_run(db, { id: "run-sup-ord", status: "awaiting_approval", created_at: T2, version_set_id: "vs_ord" });
		const first = await supersede_waiting(db, { package_id: PKG, stage: "staging", now: NOW });
		expect(first.ok).toBe(true);
		if (!first.ok) return;
		expect(first.value.map((r) => r.id)).toEqual(["run-sup-ext"]);
		const ext_events = await events_for(db, "run-sup-ext");
		expect(ext_events[0]!.payload).toEqual({ superseded_by: "run-sup-ord", by_target: "vs_ord" });

		// Reversed: external winner, orchestrated loser.
		const db2 = await setup();
		await seed_run(db2, { id: "run-sup-ord2", status: "awaiting_approval", created_at: T1, version_set_id: "vs_ord2" });
		await seed_run(db2, {
			id: "run-sup-ext2",
			status: "awaiting_approval",
			created_at: T2,
			version_set_id: null,
			commit_sha: COMMIT_A,
		});
		const second = await supersede_waiting(db2, { package_id: PKG, stage: "staging", now: NOW });
		expect(second.ok).toBe(true);
		if (!second.ok) return;
		expect(second.value.map((r) => r.id)).toEqual(["run-sup-ord2"]);
		const ord2_events = await events_for(db2, "run-sup-ord2");
		expect(ord2_events[0]!.payload).toEqual({ superseded_by: "run-sup-ext2", by_target: COMMIT_A });
	});
});

// ─── supersede_stale: dry run + all stages ──────────────────────────

describe("supersede_stale — dry run parity across stages", () => {
	let db: Database;

	beforeEach(async () => {
		db = await setup();
	});

	test("dry run returns exactly the set the real run then supersedes", async () => {
		await seed_run(db, { id: "run-sup-s1", status: "awaiting_approval", created_at: T1 });
		await seed_run(db, { id: "run-sup-s2", status: "awaiting_approval", created_at: T2 });
		await seed_run(db, { id: "run-sup-s3", status: "awaiting_approval", created_at: T3 });
		await seed_run(db, { id: "run-sup-p1", status: "awaiting_approval", stage: "production", created_at: T1 });
		await seed_run(db, { id: "run-sup-p2", status: "awaiting_approval", stage: "production", created_at: T2 });
		await seed_run(db, { id: "run-sup-other-pkg", package_id: PKG_OTHER, status: "awaiting_approval", created_at: T1 });

		const dry = await supersede_stale(db, { package_id: PKG, dry_run: true, now: NOW });
		expect(dry.ok).toBe(true);
		if (!dry.ok) return;
		const dry_ids = dry.value.superseded.map((r) => r.id).toSorted();
		expect(dry_ids).toEqual(["run-sup-p1", "run-sup-s1", "run-sup-s2"]);
		expect(dry.value.superseded.every((r) => r.superseded_by !== null)).toBe(true);
		// Dry run writes nothing.
		expect((await run_row(db, "run-sup-s1")).status).toBe("awaiting_approval");

		const real = await supersede_stale(db, { package_id: PKG, dry_run: false, now: NOW });
		expect(real.ok).toBe(true);
		if (!real.ok) return;
		expect(real.value.superseded.map((r) => r.id).toSorted()).toEqual(dry_ids);

		const runs = await all_runs(db);
		const awaiting = runs.filter((r) => r.status === "awaiting_approval");
		expect(awaiting.map((r) => r.id).toSorted()).toEqual(["run-sup-p2", "run-sup-s3"]);
		// Other packages are never touched.
		expect((await run_row(db, "run-sup-other-pkg")).status).toBe("awaiting_approval");

		const again = await supersede_stale(db, { package_id: PKG, dry_run: true, now: NOW });
		expect(again.ok).toBe(true);
		if (!again.ok) return;
		expect(again.value.superseded).toEqual([]);
	});
});

// ─── Supersede on arrival (advance_run hook) ────────────────────────

describe("supersede on arrival", () => {
	type ArrivalHarness = {
		db: Database;
		deps: TestDeps;
		template: PipelineTemplate;
	};

	const build_orchestrated = async (): Promise<ArrivalHarness> => {
		const db = await setup();
		const built = extendTemplate({});
		if (!built.ok) throw new Error("template build failed");
		const deps = make_deps(db);
		await seed_script_version(deps.cf, script_name_for({ name: "sup-pkg", stage_name: "staging" }));
		return { db, deps, template: built.value };
	};

	test("orchestrated arrival supersedes older waiters at its stage; the arrival keeps waiting", async () => {
		const h = await build_orchestrated();
		await seed_run(h.db, { id: "run-sup-old1", status: "awaiting_approval", created_at: T1 });
		await seed_run(h.db, { id: "run-sup-old2", status: "awaiting_approval", created_at: T2 });

		const created = await create_run(h.db, {
			package_id: PKG,
			template: h.template,
			manifest: default_manifest,
			version_set_id: "vs_arrival",
			previous_version_set_id: "vs_v0",
		});
		expect(created.ok).toBe(true);
		if (!created.ok) return;
		const { run, plan } = created.value;

		const started = await advance_run(h.deps, run.id, { kind: "start" }, plan);
		expect(started.ok).toBe(true);
		if (!started.ok) return;

		const arrival = await run_row(h.db, run.id);
		expect(arrival.status).toBe("awaiting_approval");
		expect(arrival.current_stage).toBe("staging");
		expect(arrival.superseded_by).toBeNull();

		for (const id of ["run-sup-old1", "run-sup-old2"]) {
			const row = await run_row(h.db, id);
			expect(row.status).toBe("superseded");
			expect(row.superseded_by).toBe(run.id);
		}
		const old1_events = await events_for(h.db, "run-sup-old1");
		expect(old1_events[0]!.payload).toEqual({ superseded_by: run.id, by_target: "vs_arrival" });
	});

	test("external arrival reaching awaiting_approval via CI staging event supersedes older waiters", async () => {
		const db = await setup();
		const PKG_EXT = "pipeline-package-sup-ext";
		await seed_package(db, "user_sup", {
			id: PKG_EXT,
			name: "sup-ext",
			deploy_mode: "external",
			external_target: external_target_fixture,
		});
		const deps = make_deps(db);
		await seed_run(db, {
			id: "run-sup-old1",
			package_id: PKG_EXT,
			status: "awaiting_approval",
			created_at: T1,
			version_set_id: null,
			commit_sha: "b".repeat(40),
		});

		const created = await create_external_run(db, {
			package_id: PKG_EXT,
			commit_sha: COMMIT_A,
			external_target: external_target_fixture,
			kind: "deploy",
		});
		expect(created.ok).toBe(true);
		if (!created.ok) return;
		const { run, plan } = created.value;

		const started = await advance_run(deps, run.id, { kind: "start" }, plan);
		expect(started.ok).toBe(true);
		// Staging is CI-own: the run waits in `deploying`, no supersede yet.
		expect((await run_row(db, run.id)).status).toBe("deploying");
		expect((await run_row(db, "run-sup-old1")).status).toBe("awaiting_approval");

		const event = await apply_external_event(deps, run.id, {
			event_kind: "deploy_completed",
			stage_name: "staging",
			payload: { sha: COMMIT_A },
		});
		expect(event.ok).toBe(true);

		const arrival = await run_row(db, run.id);
		expect(arrival.status).toBe("awaiting_approval");
		const old1 = await run_row(db, "run-sup-old1");
		expect(old1.status).toBe("superseded");
		expect(old1.superseded_by).toBe(run.id);
		const old1_events = await events_for(db, "run-sup-old1");
		expect(old1_events[0]!.payload).toEqual({ superseded_by: run.id, by_target: COMMIT_A });
	});
});

// ─── Approve vs supersede ───────────────────────────────────────────

describe("approve vs supersede", () => {
	const build = async (): Promise<{
		db: Database;
		deps: TestDeps;
		plan: ResolvedPlan;
		run_id: string;
	}> => {
		const db = await setup();
		const built = extendTemplate({});
		if (!built.ok) throw new Error("template build failed");
		const deps = make_deps(db);
		await seed_script_version(deps.cf, script_name_for({ name: "sup-pkg", stage_name: "staging" }));
		const created = await create_run(db, {
			package_id: PKG,
			template: built.value,
			manifest: default_manifest,
			version_set_id: "vs_gate",
			previous_version_set_id: "vs_v0",
		});
		if (!created.ok) throw new Error(`create_run failed: ${JSON.stringify(created.error)}`);
		const started = await advance_run(deps, created.value.run.id, { kind: "start" }, created.value.plan);
		if (!started.ok) throw new Error(`advance_run failed: ${JSON.stringify(started.error)}`);
		return { db, deps, plan: created.value.plan, run_id: created.value.run.id };
	};

	const supersede_run = async (db: Database, victim: string) => {
		// A NEWER waiter (far-future created_at) makes the victim a loser.
		await seed_run(db, { id: "run-sup-newer-waiter", status: "awaiting_approval", created_at: T_FAR });
		const result = await supersede_waiting(db, { package_id: PKG, stage: "staging", now: NOW });
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.map((r) => r.id)).toContain(victim);
	};

	test("approving a superseded run returns a conflict and dispatches nothing", async () => {
		const { db, deps, plan, run_id } = await build();
		await supersede_run(db, run_id);

		const approved = await approve_stage(
			deps,
			{ run_id, stage_name: "onebox", decision: "approved", user_id: "user_sup" },
			plan,
		);
		expect(approved.ok).toBe(false);
		if (approved.ok) return;
		expect("kind" in approved.error && approved.error.kind).toBe("conflict");
		expect(approved.error.message).toContain("superseded by run-sup-newer-waiter");

		const row = await run_row(db, run_id);
		expect(row.status).toBe("superseded");
		expect(await dispatches_for(db, run_id)).toHaveLength(0);
	});

	test("interleave: read state, supersede, then persist — the CAS returns a conflict and the run stays superseded", async () => {
		const { db, plan, run_id } = await build();
		const before = await run_row(db, run_id);
		expect(before.status).toBe("awaiting_approval");

		await supersede_run(db, run_id);

		const persisted = await update_run_state(
			db,
			run_id,
			"awaiting_approval",
			{ status: "deploying", stage_index: 1, last_deployed_index: 0 },
			plan.stages,
		);
		expect(persisted.ok).toBe(false);
		if (persisted.ok) return;
		expect(persisted.error.kind).toBe("conflict");
		expect(persisted.error.message).toContain("no longer awaiting_approval");

		const row = await run_row(db, run_id);
		expect(row.status).toBe("superseded");
		expect(row.superseded_by).toBe("run-sup-newer-waiter");
		expect(await dispatches_for(db, run_id)).toHaveLength(0);
	});

	test("a supersede landing between the approve pre-check and the re-read still leaves the run superseded", async () => {
		const { db, deps, plan, run_id } = await build();
		const inner = deps.approvals;
		// The supersede lands inside write_decision — after the pre-check,
		// before advance_run's re-read. The decision row IS written
		// (accepted window, per plan); the run stays superseded.
		const supersedes_on_write: ApprovalStore = {
			write_pending: (r, s, scope) => inner.write_pending(r, s, scope),
			read_decision: (r, s) => inner.read_decision(r, s),
			write_decision: async (r, s, decision: Decision, decided_by, reason) => {
				const written = await inner.write_decision(r, s, decision, decided_by, reason);
				await supersede_run(db, run_id);
				return written;
			},
		};
		const racing_deps = { ...deps, approvals: supersedes_on_write };

		const approved = await approve_stage(
			racing_deps,
			{ run_id, stage_name: "onebox", decision: "approved", user_id: "user_sup" },
			plan,
		);
		expect(approved.ok).toBe(false);
		if (approved.ok) return;
		expect("code" in approved.error && approved.error.code).toBe("terminal_state");

		const row = await run_row(db, run_id);
		expect(row.status).toBe("superseded");
		expect(row.superseded_by).toBe("run-sup-newer-waiter");
		expect(await dispatches_for(db, run_id)).toHaveLength(0);
	});
});
