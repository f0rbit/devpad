import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { RUN_STATUSES, STAGE_EVENT_KINDS } from "@devpad/schema/database/schema";
import { stage_statuses } from "../stage-track-model";
import {
	BADGE_VARIANT,
	DUE_STATE,
	due_state_of,
	grant_state_of,
	PR_STATE,
	RUN_IN_FLIGHT,
	RUN_NEEDS_HUMAN_STATUSES,
	RUN_STATUS,
	STAGE_EVENT,
	stage_event_spec,
	STATUS_MAPS,
	status_spec,
} from "../status";

const core_root = join(import.meta.dir, "../../..");

/** Type-checks `body` (importing status.ts as `S`) in a throwaway project under packages/core. */
const typecheck = (body: string): { ok: boolean; output: string } => {
	const dir = mkdtempSync(join(core_root, ".status-typecheck-"));
	try {
		writeFileSync(
			join(dir, "tsconfig.json"),
			JSON.stringify({ extends: "../tsconfig.json", include: ["fixture.ts"], compilerOptions: { noEmit: true } }),
		);
		writeFileSync(join(dir, "fixture.ts"), `import type * as S from "../src/ui/status";\n${body}\n`);
		const tsc = createRequire(join(core_root, "package.json")).resolve("typescript/bin/tsc");
		const run = Bun.spawnSync([process.execPath, tsc, "-p", dir]);
		return { ok: run.exitCode === 0, output: run.stdout.toString() + run.stderr.toString() };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
};

describe("status maps", () => {
	test("tones follow the audit vocabulary: amber = human, blue = machine, rolled back neutral", () => {
		expect(status_spec("run", "awaiting_approval").tone).toBe("warning");
		expect(status_spec("run", "unconfirmed").tone).toBe("warning");
		expect(status_spec("run", "deploying").tone).toBe("info");
		expect(status_spec("run", "baking").tone).toBe("info");
		expect(status_spec("run", "rolling_back").tone).toBe("info");
		expect(status_spec("run", "rolled_back").tone).toBe("neutral");
		expect(status_spec("run", "cancelled").tone).toBe("neutral");
		expect(status_spec("run", "completed").tone).toBe("success");
		expect(status_spec("run", "failed").tone).toBe("error");
	});

	test("StatusBadge renders the library variant for the tone", () => {
		expect(BADGE_VARIANT[status_spec("run", "awaiting_approval").tone]).toBe("warning");
		expect(BADGE_VARIANT[status_spec("run", "deploying").tone]).toBe("info");
		expect(BADGE_VARIANT[status_spec("run", "rolled_back").tone]).toBe("default");
	});

	test("every RUN_STATUSES value has an entry at runtime too", () => {
		expect(Object.keys(RUN_STATUS).toSorted()).toEqual([...RUN_STATUSES].toSorted());
	});

	test("every STAGE_EVENT_KINDS value has an entry; a request for a human is amber", () => {
		expect(Object.keys(STAGE_EVENT).toSorted()).toEqual([...STAGE_EVENT_KINDS].toSorted());
		expect(STAGE_EVENT.approval_requested.tone).toBe("warning");
		expect(STAGE_EVENT.deploy_failed.tone).toBe("error");
	});

	test("labels are lowercase and non-empty everywhere", () => {
		for (const map of Object.values(STATUS_MAPS)) {
			for (const spec of Object.values<{ label: string }>(map)) {
				expect(spec.label.length).toBeGreaterThan(0);
				expect(spec.label).toBe(spec.label.toLowerCase());
			}
		}
	});

	test("a draft is the author still working: neutral, not waiting on a reviewer", () => {
		expect(status_spec("signoff", "draft").tone).toBe("neutral");
		expect(status_spec("signoff", "in_review").tone).toBe("warning");
		expect(status_spec("signoff", "pending").tone).toBe("warning");
	});

	test("no due date is neutral, never red; merged PRs take the chart-6 hue", () => {
		expect(DUE_STATE.none.tone).toBe("neutral");
		expect(PR_STATE.merged.hue).toBe("chart-6");
	});
});

describe("exhaustiveness (typecheck)", () => {
	test(
		"a RUN_STATUSES value without a map entry fails typecheck; the unchanged union passes",
		() => {
			const grown = typecheck(
				`type Grown = import("@devpad/schema/database/schema").RunStatus | "paused_for_review";\n` +
					`declare const run: typeof import("../src/ui/status").RUN_STATUS;\n` +
					`export const x = run satisfies Record<Grown, S.StatusSpec>;`,
			);
			expect(grown.ok).toBe(false);
			expect(grown.output).toContain("paused_for_review");

			const control = typecheck(
				`declare const run: typeof import("../src/ui/status").RUN_STATUS;\n` +
					`export const x = run satisfies Record<import("@devpad/schema/database/schema").RunStatus, S.StatusSpec>;`,
			);
			expect(control.output).toBe("");
			expect(control.ok).toBe(true);
		},
		{ timeout: 120_000 },
	);
});

describe("due_state_of", () => {
	const now = new Date("2026-12-09T12:00:00Z");
	test("classifies against now", () => {
		expect(due_state_of(null, now)).toBe("none");
		expect(due_state_of("", now)).toBe("none");
		expect(due_state_of("not a date", now)).toBe("none");
		expect(due_state_of("2026-12-08T12:00:00Z", now)).toBe("overdue");
		expect(due_state_of("2026-12-10T12:00:00Z", now)).toBe("due_soon");
		expect(due_state_of("2026-12-20T12:00:00Z", now)).toBe("future");
	});
});

describe("grant_state_of", () => {
	test("reads the row", () => {
		expect(grant_state_of({ granted_at: null, auto_approved: true })).toBe("auto");
		expect(grant_state_of({ granted_at: "2026-12-01", auto_approved: false })).toBe("approved");
		expect(grant_state_of({ granted_at: null, auto_approved: false })).toBe("pending");
	});
});

describe("stage_statuses", () => {
	const stages = [{ name: "staging" }, { name: "canary" }, { name: "production" }];
	test("done before current, upcoming after", () => {
		expect(stage_statuses(stages, "canary")).toEqual(["completed", "current", "upcoming"]);
	});
	test("done_count marks a finished run fully done", () => {
		expect(stage_statuses(stages, null, 3)).toEqual(["completed", "completed", "completed"]);
	});
	test("an unknown current stage highlights nothing", () => {
		expect(stage_statuses(stages, "nope")).toEqual(["upcoming", "upcoming", "upcoming"]);
	});
});

describe("stage_event_spec", () => {
	test("a manual verdict reads approved / denied", () => {
		expect(stage_event_spec("gate_verdict", { type: "manual", verdict: "Pass" })).toEqual({
			tone: "success",
			label: "approved",
			icon: "check",
		});
		expect(stage_event_spec("gate_verdict", { type: "manual", verdict: "Fail" })).toEqual({
			tone: "error",
			label: "denied",
			icon: "x",
		});
	});

	test("an automatic verdict names the gate; lowercase legacy verdicts still read", () => {
		expect(stage_event_spec("gate_verdict", { type: "auto", verdict: "Pass" }).label).toBe("auto gate passed");
		expect(stage_event_spec("gate_verdict", { type: "auto", verdict: "pass" }).tone).toBe("success");
		expect(stage_event_spec("gate_verdict", { type: "analysis", verdict: "Fail" })).toEqual({
			tone: "error",
			label: "gate failed",
			icon: "x",
		});
	});

	test("an unreadable payload, a pending verdict or another kind keeps the generic spec", () => {
		expect(stage_event_spec("gate_verdict", null)).toBe(STAGE_EVENT.gate_verdict);
		expect(stage_event_spec("gate_verdict", { type: "manual" })).toBe(STAGE_EVENT.gate_verdict);
		expect(stage_event_spec("gate_verdict", { type: "manual", verdict: "pending" })).toBe(STAGE_EVENT.gate_verdict);
		expect(stage_event_spec("deploy_started", { verdict: "Pass" })).toBe(STAGE_EVENT.deploy_started);
	});
});

describe("run status facts", () => {
	test("needs-human is exactly the warning-toned statuses", () => {
		const warning = RUN_STATUSES.filter((status) => RUN_STATUS[status].tone === "warning");
		expect([...RUN_NEEDS_HUMAN_STATUSES].toSorted()).toEqual(warning.toSorted());
	});

	test("every needs-human run is still in flight", () => {
		for (const status of RUN_NEEDS_HUMAN_STATUSES) expect(RUN_IN_FLIGHT[status]).toBe(true);
	});

	test("superseded is neutral, inert and out of flight — not a second 'cancelled'", () => {
		expect(RUN_STATUS.superseded.tone).toBe("neutral");
		expect(RUN_STATUS.superseded.icon).not.toBe(RUN_STATUS.cancelled.icon);
		expect(RUN_IN_FLIGHT.superseded).toBe(false);
		expect(STAGE_EVENT.superseded.tone).toBe("neutral");
	});
});
