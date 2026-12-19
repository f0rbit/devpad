import { describe, expect, it } from "bun:test";
import { RUN_STATUSES, STAGE_EVENT_KINDS } from "../database/schema.js";
import { run_status, stage_event_kind } from "../validation.js";
import { pipeline_run_wire, pipelines_supersede_stale_wire } from "../pipelines/wire.js";

describe("run_status", () => {
	it("is derived from RUN_STATUSES — every status parses, including superseded", () => {
		for (const status of RUN_STATUSES) {
			expect(run_status.safeParse(status).success).toBe(true);
		}
		expect(run_status.safeParse("superseded").success).toBe(true);
	});

	it("rejects an unknown status", () => {
		expect(run_status.safeParse("paused_for_review").success).toBe(false);
	});

	it("stays in sync with the const — a new value parses without a second edit", () => {
		const parsed_values = RUN_STATUSES.map((s) => run_status.parse(s));
		expect(new Set(parsed_values).size).toBe(RUN_STATUSES.length);
	});
});

describe("stage_event_kind", () => {
	it("is derived from STAGE_EVENT_KINDS — every kind parses, including superseded", () => {
		for (const kind of STAGE_EVENT_KINDS) {
			expect(stage_event_kind.safeParse(kind).success).toBe(true);
		}
		expect(stage_event_kind.safeParse("superseded").success).toBe(true);
	});

	it("rejects an unknown kind", () => {
		expect(stage_event_kind.safeParse("superseded_by_human").success).toBe(false);
	});
});

describe("pipeline_run_wire.superseded_by", () => {
	const base_run = {
		id: "run_1",
		created_at: "2026-12-19 00:00:00",
		updated_at: "2026-12-19 00:00:00",
		deleted: false,
		created_by: "api",
		modified_by: "api",
		protected: false,
		package_id: "pkg_1",
		version_set_id: null,
		commit_sha: null,
		shape: "gradual",
		kind: "deploy",
		status: "awaiting_approval",
		current_stage: "staging",
		resolved_rollout: { type: "atomic" },
		resolved_gates: {},
		forced_atomic_reason: null,
		started_at: null,
		finished_at: null,
		error: null,
	};

	it("accepts a run row carrying superseded_by", () => {
		const parsed = pipeline_run_wire.parse({ ...base_run, status: "superseded", superseded_by: "run_2" });
		expect(parsed.superseded_by).toBe("run_2");
	});

	it("defaults a missing superseded_by to null (old orchestrator tolerance)", () => {
		const parsed = pipeline_run_wire.parse(base_run);
		expect(parsed.superseded_by).toBe(null);
	});

	it("rejects a non-string superseded_by", () => {
		expect(pipeline_run_wire.safeParse({ ...base_run, superseded_by: 7 }).success).toBe(false);
	});
});

describe("pipelines_supersede_stale_wire", () => {
	it("parses the dry-run and real shapes", () => {
		const value = {
			dry_run: true,
			superseded: [{ id: "run_1", stage: "production", superseded_by: "run_2" }],
		};
		expect(pipelines_supersede_stale_wire.parse(value)).toEqual(value);
		expect(pipelines_supersede_stale_wire.parse({ dry_run: false, superseded: [] })).toEqual({
			dry_run: false,
			superseded: [],
		});
	});

	it("rejects a superseded entry missing any of the three fields", () => {
		expect(pipelines_supersede_stale_wire.safeParse({ dry_run: true, superseded: [{ id: "run_1" }] }).success).toBe(
			false,
		);
	});
});
