/**
 * @module pipelines/run-do
 *
 * `PipelineRunDO` — Durable Object run host. Thin wrapper around the
 * `@devpad/core` runs service. The DO is purely a scheduling /
 * dispatch shell:
 *
 * - The run id is `ctx.id.toString()` — every DO instance is keyed by
 *   `idFromName(run_id)` from the parent Worker.
 * - State of the run lives in D1 (`pipeline_run`, `pipeline_stage_event`,
 *   `pipeline_approval`). The DO **rehydrates** from D1 on every call
 *   via the `runs.ts` service.
 * - The DO's `ctx.storage` only holds in-flight scheduling state:
 *   `plan` (resolved plan snapshot — small, immutable for the run),
 *   `last_alarm_ms` (for observability/dedup), `last_event_id` (for
 *   idempotency, reserved for Phase 2 webhook handling).
 * - `fetch()` is a small internal RPC: `/advance`, `/approve`,
 *   `/cancel`, `/rollback`, `/state` (debug).
 * - `alarm()` fires `tick_bake_complete` (bake purpose) or, when the
 *   alarm was armed as an external deploy timeout, parks the run in
 *   `unconfirmed`. No business logic here.
 *
 * If you find yourself writing transition logic in this file, stop —
 * push it down into `runs.ts` / `state-machine.ts`.
 */

import {
	advance_run,
	apply_external_event,
	approve_stage,
	cancel_run,
	external_plan,
	get_run,
	is_terminal_status,
	parse_external_target,
	redispatch,
	latest_dispatch_failed,
	request_rollback,
	tick_bake_complete,
	tick_deploy_timeout,
} from "@devpad/core/services/pipelines";
import type {
	AdvanceError,
	ExternalEventInput,
	ExternalEventOutcome,
	ResolvedPlan,
	RunDeps,
	RunEvent,
	TransitionOutput,
} from "@devpad/core/services/pipelines";
import { get_package } from "@devpad/core/services/pipelines/packages";
import type { Result } from "@f0rbit/corpus";
import { z } from "zod";
import { resolved_plan_schema } from "./plan-schema";
import { header_pairs, is_record } from "./record";

const plan_body = z.object({ plan: z.unknown(), actor: z.string().optional() });

/**
 * Approve body arriving from the route layer. `actor` is the
 * `X-Devpad-Actor` value — the route has already verified admin identity
 * + human channel before this DO fetch happens; the DO itself is not a
 * trust boundary for it, so it's recorded verbatim.
 */
const approve_body = z.object({
	stage_name: z.string(),
	decision: z.enum(["approved", "denied"]),
	actor: z.string(),
	reason: z.string().optional(),
	plan: z.unknown(),
});

const STORAGE_KEYS = {
	plan: "plan",
	last_alarm_ms: "last_alarm_ms",
	last_event_id: "last_event_id",
	alarm_purpose: "alarm_purpose",
} as const;

/** What the currently-armed alarm is for — bake windows vs external deploy timeouts. */
export type AlarmPurpose = "bake" | "external_timeout";

/**
 * Structural shape for the DurableObjectState slice the orchestrator
 * actually touches. Matches both `@cloudflare/workers-types`'s
 * `DurableObjectState` and the in-memory fake.
 */
export type DoCtx = {
	/** `name` is set when the id came from `idFromName` (the route layer always does). */
	id: { name?: string; toString(): string };
	storage: {
		get<T = unknown>(key: string): Promise<T | undefined>;
		put(key: string, value: unknown): Promise<void>;
		delete(key: string): Promise<boolean>;
		getAlarm(): Promise<number | null>;
		setAlarm(ms: number): Promise<void>;
		deleteAlarm(): Promise<void>;
	};
};

export type RunDoServices = {
	deps: RunDeps;
	/** Test seam — defaults to `Date.now`. Lets unit tests pin time. */
	now?: () => number;
};

// `init.headers` is `ResponseInit["headers"]` — may be a `Headers` instance
// (not a plain object), so spreading it directly can silently drop entries.
const response_header_entries = (h: ResponseInit["headers"]): Array<[string, string]> => {
	return header_pairs(h);
};

const json = (value: unknown, init?: ResponseInit): Response => {
	const headers = new Headers({ "content-type": "application/json" });
	for (const [key, value_] of response_header_entries(init?.headers)) headers.set(key, value_);
	return new Response(JSON.stringify(value), { ...init, headers });
};

const json_ok = (value: unknown): Response => json({ ok: true, value });

/**
 * Wire-shaped error envelope. Normalises service-layer `kind` to the
 * public `code` discriminator and flattens any accidental Result
 * wrapping so the response is never double-wrapped. Mirror of
 * `routes.ts`'s `to_wire_error` — kept local to avoid a cross-module
 * helper that pulls Hono into the DO bundle.
 */
type WireError = { code: string; message?: string } & Record<string, unknown>;

const to_wire_error = (input: unknown): WireError => {
	if (!is_record(input)) return { code: "unknown", message: String(input) };
	if (input.ok === false && "error" in input) return to_wire_error(input.error);
	const code = typeof input.code === "string" ? input.code : typeof input.kind === "string" ? input.kind : "unknown";
	const { kind: _kind, code: _code, ok: _ok, ...rest } = input;
	return { code, ...rest };
};

const json_err = (status: number, error: unknown): Response =>
	json({ ok: false, error: to_wire_error(error) }, { status });

const STATUS_BY_CODE: Record<string, number> = {
	forbidden: 403,
	not_found: 404,
	no_previous_version: 409,
	terminal_state: 409,
	invalid_event: 409,
	conflict: 409,
	validation_error: 400,
	missing_gate: 500,
};

const error_to_status = (error: AdvanceError): number => {
	const code = "code" in error ? error.code : "kind" in error ? error.kind : "";
	return STATUS_BY_CODE[code] ?? 500;
};

/**
 * Workers Logs breadcrumb for 5xx from the DO. The bare `code` alone
 * (e.g. store_error) is not enough to root-cause a D1 failure — carry
 * operation + message; DB error strings are SQLite messages, safe to
 * log (no secrets or tokens).
 */
const log_5xx = (route: string, run_id: string | undefined, status: number, error: AdvanceError): void => {
	const wire = to_wire_error(error);
	console.error(
		JSON.stringify({
			scope: "pipelines:do",
			status,
			route,
			run_id,
			error: { code: wire.code, operation: wire.operation, message: wire.message },
		}),
	);
};

const result_to_response = <T>(
	result: Result<T, AdvanceError>,
	context?: { route: string; run_id?: string },
): Response => {
	if (result.ok) return json_ok(result.value);
	const status = error_to_status(result.error);
	if (context !== undefined && status >= 500) log_5xx(context.route, context.run_id, status, result.error);
	return json_err(status, result.error);
};

/**
 * Pure handler factory. The actual DO class delegates to one of these
 * — keeping the logic on a plain function means the in-memory test
 * harness can call the same code without constructing a real
 * Cloudflare DO.
 */
export const make_run_handler = (ctx: DoCtx, services: RunDoServices) => {
	const now = services.now ?? Date.now;
	// Prefer `id.name` so the run_id matches the D1 row id used by the
	// orchestrator route (`idFromName(row_id)`). Falls back to the hex
	// id for in-memory tests that construct DoCtx directly.
	const run_id = ctx.id.name ?? ctx.id.toString();

	const persist_plan = async (plan: ResolvedPlan): Promise<void> => {
		await ctx.storage.put(STORAGE_KEYS.plan, plan);
	};

	// Body and stored plans are both untyped at this boundary — parse, never trust.
	const load_plan_or_body = async (body_plan: unknown): Promise<ResolvedPlan | null> => {
		if (body_plan !== undefined && body_plan !== null) {
			const parsed = resolved_plan_schema.safeParse(body_plan);
			if (!parsed.success) return null;
			await persist_plan(parsed.data);
			return parsed.data;
		}
		const stored = resolved_plan_schema.safeParse(await ctx.storage.get(STORAGE_KEYS.plan));
		return stored.success ? stored.data : null;
	};

	const arm_external_timeout = async (timeout_ms: number): Promise<void> => {
		const fire_at = now() + timeout_ms;
		await ctx.storage.setAlarm(fire_at);
		await ctx.storage.put(STORAGE_KEYS.last_alarm_ms, fire_at);
		await ctx.storage.put(STORAGE_KEYS.alarm_purpose, "external_timeout" satisfies AlarmPurpose);
	};

	const disarm = async (): Promise<void> => {
		await ctx.storage.deleteAlarm();
		await ctx.storage.delete(STORAGE_KEYS.last_alarm_ms);
		await ctx.storage.delete(STORAGE_KEYS.alarm_purpose);
	};

	const schedule_alarm_if_needed = async (output: TransitionOutput, plan: ResolvedPlan): Promise<void> => {
		// External deploy mode (#155): every time a commit-target run
		// enters `deploying`, re-arm the deploy-timeout alarm. Both the
		// staging no-op (waiting for CI) and the production dispatch
		// (waiting for CI) pass through here.
		if (output.kind === "needs_deploy" && plan.target.kind === "commit" && plan.external_timeout_ms !== null) {
			// A failed dispatch has no CI to wait for. A failed read arms
			// anyway: `tick_deploy_timeout` checks again.
			const failed = await latest_dispatch_failed(services.deps.db, run_id, output.stage.name);
			if (failed.ok && failed.value) return disarm();
			await arm_external_timeout(plan.external_timeout_ms);
			return;
		}
		if (output.kind !== "needs_bake_schedule") return;
		const fire_at = now() + output.duration_ms;
		await ctx.storage.setAlarm(fire_at);
		await ctx.storage.put(STORAGE_KEYS.last_alarm_ms, fire_at);
		await ctx.storage.put(STORAGE_KEYS.alarm_purpose, "bake" satisfies AlarmPurpose);
	};

	/**
	 * The ONE alarm-arming funnel for every advancing handler
	 * (pipeline-supersede plan, finding 2): advance, approve, alarm and
	 * external-event. Arming happens ONLY through this helper, so no
	 * path can skip it — `handle_external_event` used to return without
	 * re-arming at all. Accepts a plain `TransitionOutput` result (from
	 * `advance_run`/`approve_stage`/`tick_*`) or an
	 * `ExternalEventOutcome` (arming only when `acted`). Non-ok results
	 * arm nothing.
	 */
	const arm_after = async (
		result: Result<TransitionOutput | ExternalEventOutcome, AdvanceError>,
		plan: ResolvedPlan,
	): Promise<void> => {
		if (!result.ok) return;
		const value = result.value;
		if ("acted" in value) {
			if (value.acted) await schedule_alarm_if_needed(value.output, plan);
			return;
		}
		await schedule_alarm_if_needed(value, plan);
	};

	/**
	 * The package-derived plan for THIS run — the same reconstruction
	 * core's external-event path uses (`external_event_plan` in
	 * `runs.ts`). Plan reconstruction, not transition logic: the DO must
	 * not keep business rules, but it needs a plan to arm against, and
	 * the stored snapshot can go stale when the package's timeout is
	 * updated. `null` = cannot reconstruct → arming is skipped, exactly
	 * like `plan_unavailable` in the route layer.
	 */
	const package_plan_for_run = async (): Promise<ResolvedPlan | null> => {
		const run = await get_run(services.deps.db, run_id);
		if (!run.ok) return null;
		const pkg = await get_package(services.deps.db, run.value.package_id);
		if (!pkg.ok) return null;
		const external_target = parse_external_target(pkg.value.external_target);
		if (!external_target.ok) return null;
		return external_plan(external_target.value, run.value.commit_sha ?? "", run.value.kind);
	};

	const advance = async (plan: ResolvedPlan, event: RunEvent): Promise<Result<TransitionOutput, AdvanceError>> => {
		const result = await advance_run(services.deps, run_id, event, plan);
		await arm_after(result, plan);
		return result;
	};

	const handle_advance = async (body: unknown): Promise<Response> => {
		const parsed = plan_body.safeParse(body);
		if (!parsed.success) return json_err(400, { code: "invalid_body", issues: parsed.error.issues });
		const plan = await load_plan_or_body(parsed.data.plan);
		if (plan === null) return json_err(400, { code: "missing_plan" });
		const result = await advance(plan, { kind: "start", actor: parsed.data.actor });
		return result_to_response(result, { route: "advance", run_id });
	};

	const handle_approve = async (body: unknown): Promise<Response> => {
		const parsed = approve_body.safeParse(body);
		if (!parsed.success) return json_err(400, { code: "invalid_body", issues: parsed.error.issues });
		const plan = await load_plan_or_body(parsed.data.plan);
		if (plan === null) return json_err(400, { code: "missing_plan" });
		const result = await approve_stage(
			services.deps,
			{
				run_id,
				stage_name: parsed.data.stage_name,
				decision: parsed.data.decision,
				user_id: parsed.data.actor,
				reason: parsed.data.reason,
			},
			plan,
		);
		await arm_after(result, plan);
		return result_to_response(result, { route: "approve", run_id });
	};

	const handle_cancel = async (body: unknown): Promise<Response> => {
		const parsed = plan_body.safeParse(body);
		if (!parsed.success) return json_err(400, { code: "invalid_body", issues: parsed.error.issues });
		const plan = await load_plan_or_body(parsed.data.plan);
		if (plan === null) return json_err(400, { code: "missing_plan" });
		const result = await cancel_run(services.deps.db, run_id, plan);
		await ctx.storage.deleteAlarm();
		if (!result.ok) return result_to_response(result, { route: "cancel", run_id });
		return json_ok({ kind: "done" });
	};

	const handle_rollback = async (body: unknown): Promise<Response> => {
		const parsed = plan_body.safeParse(body);
		if (!parsed.success) return json_err(400, { code: "invalid_body", issues: parsed.error.issues });
		const plan = await load_plan_or_body(parsed.data.plan);
		if (plan === null) return json_err(400, { code: "missing_plan" });
		const result = await request_rollback(services.deps, run_id, plan);
		await ctx.storage.deleteAlarm();
		return result_to_response(result, { route: "rollback", run_id });
	};

	/**
	 * `POST /external-event` — externally-ingested CI stage events
	 * (#155). The stage event service forwards every
	 * transition-relevant webhook here with the stage name + payload;
	 * the runs service decides acceptance (external + current stage +
	 * SHA match). Orchestration never enters this file.
	 */
	const handle_external_event = async (body: unknown): Promise<Response> => {
		const parsed = z
			.object({
				kind: z.literal("external_event"),
				event_kind: z.enum(["deploy_completed", "deploy_failed"]),
				stage_name: z.string().min(1),
				payload: z.unknown().optional(),
			})
			.safeParse(body);
		if (!parsed.success) return json_err(400, { code: "invalid_body", issues: parsed.error.issues });
		const input: ExternalEventInput = {
			event_kind: parsed.data.event_kind,
			stage_name: parsed.data.stage_name,
			payload: parsed.data.payload,
		};
		const result = await apply_external_event(services.deps, run_id, input);
		if (result.ok) {
			const plan = await package_plan_for_run();
			if (plan !== null) await arm_after(result, plan);
		}
		return result_to_response(result, { route: "external-event", run_id });
	};

	/**
	 * `POST /redispatch` — human-only (enforced upstream by
	 * `require_human_actor`); flips a FAILED dispatch row back to claimed
	 * via a guarded UPDATE and dispatches exactly once.
	 */
	const handle_redispatch = async (body: unknown): Promise<Response> => {
		const parsed = z.object({ actor: z.string().min(1) }).safeParse(body);
		if (!parsed.success) return json_err(400, { code: "invalid_body", issues: parsed.error.issues });
		const result = await redispatch(services.deps, run_id, parsed.data.actor);
		if (result.ok && result.value.claimed) {
			const plan = await package_plan_for_run();
			if (plan?.external_timeout_ms != null) await arm_external_timeout(plan.external_timeout_ms);
		}
		return result_to_response(result, { route: "redispatch", run_id });
	};

	const handle_state = async (): Promise<Response> => {
		const stored_plan = resolved_plan_schema.safeParse(await ctx.storage.get(STORAGE_KEYS.plan));
		const plan = stored_plan.success ? stored_plan.data : null;
		const last_alarm_ms = (await ctx.storage.get<number>(STORAGE_KEYS.last_alarm_ms)) ?? null;
		return json_ok({ run_id, plan, last_alarm_ms });
	};

	const handle = async (request: Request): Promise<Response> => {
		const url = new URL(request.url);
		const segments = url.pathname.split("/").filter(Boolean);
		const action = segments[segments.length - 1] ?? "";

		if (request.method === "GET" && action === "state") return handle_state();

		if (request.method !== "POST") return json_err(405, { code: "method_not_allowed" });

		let body: unknown = null;
		try {
			const parsed_body: unknown = await request.json();
			body = parsed_body;
		} catch (error) {
			// Surfaced to the caller as 400 invalid_json below; logged so it is visible.
			console.error("[run-do] request body was not JSON:", error instanceof Error ? error.message : String(error));
			body = null;
		}
		if (body === null) return json_err(400, { code: "invalid_json" });

		if (action === "advance") return handle_advance(body);
		if (action === "approve") return handle_approve(body);
		if (action === "cancel") return handle_cancel(body);
		if (action === "rollback") return handle_rollback(body);
		if (action === "external-event") return handle_external_event(body);
		if (action === "redispatch") return handle_redispatch(body);

		return json_err(404, { code: "no_route", path: url.pathname });
	};

	const fire_alarm = async (): Promise<void> => {
		// Idempotency guard: if the run reached a terminal state between
		// `setAlarm` and the alarm firing (e.g. an out-of-band cancel or
		// rollback), drop the alarm cleanly without trying to advance the
		// state machine — `tick_bake_complete` would `terminal_state`-error
		// on the next transition and we'd emit a spurious pulse event.
		const run = await get_run(services.deps.db, run_id);
		if (run.ok && is_terminal_status(run.value.status)) {
			await ctx.storage.deleteAlarm();
			await ctx.storage.delete(STORAGE_KEYS.last_alarm_ms);
			await ctx.storage.delete(STORAGE_KEYS.alarm_purpose);
			return;
		}
		const plan = await ctx.storage.get<ResolvedPlan>(STORAGE_KEYS.plan);
		if (plan === undefined) return;
		await ctx.storage.delete(STORAGE_KEYS.last_alarm_ms);
		const purpose = (await ctx.storage.get<AlarmPurpose>(STORAGE_KEYS.alarm_purpose)) ?? "bake";

		if (purpose === "external_timeout") {
			// #155: the timeout only parks the run while it is actually
			// waiting on CI in `deploying`. A gate wait (manual approval)
			// or any other state is not a lost dispatch — drop the alarm
			// without touching the state machine.
			await ctx.storage.delete(STORAGE_KEYS.alarm_purpose);
			await ctx.storage.deleteAlarm();
			if (!run.ok || run.value.status !== "deploying") return;
			const timed_out = await tick_deploy_timeout(services.deps, run_id, plan);
			if (!timed_out.ok) log_5xx("alarm:external_timeout", run_id, error_to_status(timed_out.error), timed_out.error);
			await arm_after(timed_out, plan);
			return;
		}

		const result = await tick_bake_complete(services.deps, run_id, plan);
		if (!result.ok) log_5xx("alarm:bake", run_id, error_to_status(result.error), result.error);
		await arm_after(result, plan);
	};

	return { handle, fire_alarm, persist_plan, advance };
};

/**
 * Production DO class shape. The actual constructor lives in
 * `index.ts` where the env → RunDeps wiring is decided. We export the
 * type alias here so wrangler.jsonc's
 * `durable_objects.bindings[].class_name` references something
 * structural.
 */
export type PipelineRunDOLike = {
	fetch(request: Request): Promise<Response>;
	alarm(): Promise<void>;
};
