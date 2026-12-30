/**
 * Shared driver for the orchestrator workerd suites (verification-hardening
 * 4.3). Every suite boots the BUILT orchestrator bundle
 * (`bun run build:orchestrator`) in workerd via `tests/runtime/workerd.ts`
 * — real `PipelineRunDO`, real routes, real local D1 with FK enforcement —
 * with vault's `GITHUB` / `CLOUDFLARE` entrypoints bound to the
 * contract-validating fake (`tests/runtime/fixtures/fake-vault.ts`).
 *
 * Black-box only: everything goes over HTTP to the Worker, except seeding
 * `user` rows (no orchestrator route creates users) and reading the fake
 * vault's call ledger.
 */
import { expect } from "bun:test";
import {
	pipeline_dispatch_ledger_wire,
	pipeline_ingest_response_wire,
	pipeline_package_wire,
	pipeline_run_start_wire,
	pipeline_run_wire,
	pipeline_stage_event_list_wire,
	pipelines_ok_envelope,
} from "@devpad/schema/pipelines";
import type { Result } from "@f0rbit/corpus";
import { z } from "zod";
import {
	dispose_runtime_cache,
	type HarnessError,
	start_workerd,
	type WorkerdHandle,
} from "../../../../tests/runtime/workerd";

/** Test-only admin bearer bound as the orchestrator's PIPELINES_TOKEN. Not a secret. */
export const ADMIN_TOKEN = "workerd-orchestrator-admin-token";
export const FAKE_VAULT = "fake-vault.ts";

export const SHA_A = "a".repeat(40);
export const SHA_B = "b".repeat(40);

/** Request deadline: a hung DO round-trip fails the test instead of stalling it. */
const REQUEST_TIMEOUT_MS = 10_000;

/** Every suite's owners and approvers, including the ids that exist as no user (they must reach the FK check). */
const OPERATOR_IDS = [
	...["fk", "lifecycle", "redispatch", "supersede", "timeout"].flatMap((suite) => [
		`user_${suite}_owner`,
		`user_${suite}_approver`,
	]),
	"user_does_not_exist",
	"system",
	"system:auto-approve",
].join(",");

export const boot_orchestrator = (): Promise<Result<WorkerdHandle, HarnessError>> =>
	start_workerd({
		worker: "orchestrator",
		overrides: { PIPELINES_TOKEN: ADMIN_TOKEN, PIPELINES_OPERATOR_IDS: OPERATOR_IDS },
		services: { GITHUB: FAKE_VAULT, CLOUDFLARE: FAKE_VAULT },
	});

/**
 * Per-file teardown for a suite's `afterAll`: stops the Worker (deletes its
 * persist dir) AND frees this process's harness cache dirs. The explicit
 * cache call is load-bearing — `bun test` does not run `process` `exit` /
 * `beforeExit` handlers (bun 1.4.4), so the harness's at-exit backstop never
 * fires here and a file that skips it leaks its `devpad-workerd-cache-*` dirs.
 */
export const dispose_orchestrator = async (h: WorkerdHandle | null): Promise<void> => {
	await h?.dispose();
	await dispose_runtime_cache();
};

export const admin_headers = (): Record<string, string> => ({ authorization: `Bearer ${ADMIN_TOKEN}` });

/** devpad main Worker forwarding contract (#156): admin bearer + human actor headers. */
export const human_headers = (actor: string): Record<string, string> => ({
	...admin_headers(),
	"x-devpad-actor": actor,
	"x-devpad-actor-channel": "user",
});

export type Reply = { status: number; body: unknown };

export const call = async (
	h: WorkerdHandle,
	method: "GET" | "POST",
	path: string,
	options: { body?: unknown; headers?: Record<string, string> } = {},
): Promise<Reply> => {
	const headers = { "content-type": "application/json", ...(options.headers ?? admin_headers()) };
	const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
	const init: RequestInit =
		method === "GET"
			? { method, headers, signal }
			: { method, headers, signal, body: JSON.stringify(options.body ?? {}) };
	const res = await fetch(new URL(path, h.url), init);
	const body: unknown = await res.json();
	return { status: res.status, body };
};

const error_envelope = z.object({
	ok: z.literal(false),
	error: z.object({ code: z.string(), message: z.string().optional() }).passthrough(),
});

export const error_of = (reply: Reply): z.infer<typeof error_envelope>["error"] =>
	error_envelope.parse(reply.body).error;

export const seed_user = async (h: WorkerdHandle, id: string): Promise<void> => {
	await h.d1.prepare("INSERT INTO user (id, name) VALUES (?, ?)").bind(id, id).run();
};

export const create_external_package = async (
	h: WorkerdHandle,
	input: { id: string; owner_id: string; timeout_ms?: number },
): Promise<void> => {
	const reply = await call(h, "POST", "/packages", {
		body: {
			id: input.id,
			name: input.id,
			owner_id: input.owner_id,
			deploy_mode: "external",
			external_target: {
				repo: "acme/widget",
				workflow: "deploy.yml",
				ref: "main",
				timeout_ms: input.timeout_ms ?? 2_700_000,
				gate: { type: "manual" },
			},
		},
	});
	expect(reply.status).toBe(200);
	pipelines_ok_envelope(pipeline_package_wire).parse(reply.body);
	await h.d1
		.prepare(
			"INSERT INTO pipeline_grant (id, package_id, stage_name, scope, granted_at, auto_approved) VALUES (?, ?, 'production', 'github:dispatch:acme/widget/deploy.yml', CURRENT_TIMESTAMP, 1)",
		)
		.bind(`pipeline-grant_${input.id}`, input.id)
		.run();
};

export const start_run = async (h: WorkerdHandle, package_id: string, sha: string = SHA_A): Promise<string> => {
	const reply = await call(h, "POST", "/runs", { body: { package_id, commit_sha: sha } });
	expect(reply.status).toBe(200);
	return pipelines_ok_envelope(pipeline_run_start_wire).parse(reply.body).value.run_id;
};

export const get_run = async (h: WorkerdHandle, run_id: string): Promise<z.infer<typeof pipeline_run_wire>> => {
	const reply = await call(h, "GET", `/runs/${run_id}`);
	expect(reply.status).toBe(200);
	return pipelines_ok_envelope(pipeline_run_wire).parse(reply.body).value;
};

export const run_events = async (
	h: WorkerdHandle,
	run_id: string,
): Promise<z.infer<typeof pipeline_stage_event_list_wire>> => {
	const reply = await call(h, "GET", `/runs/${run_id}/events`);
	expect(reply.status).toBe(200);
	return pipelines_ok_envelope(pipeline_stage_event_list_wire).parse(reply.body).value;
};

export const dispatch_ledger = async (
	h: WorkerdHandle,
	run_id: string,
): Promise<z.infer<typeof pipeline_dispatch_ledger_wire>> => {
	const reply = await call(h, "GET", `/runs/${run_id}/dispatches`);
	expect(reply.status).toBe(200);
	return pipelines_ok_envelope(pipeline_dispatch_ledger_wire).parse(reply.body).value;
};

/** CI's report for a stage, as the admin identity (the bearer CI's session also satisfies). */
export const ingest = async (
	h: WorkerdHandle,
	run_id: string,
	event: { stage_name: string; kind: "deploy_started" | "deploy_completed" | "deploy_failed"; sha: string },
): Promise<{ status: number; value: z.infer<typeof pipeline_ingest_response_wire> }> => {
	const reply = await call(h, "POST", `/runs/${run_id}/events`, {
		body: {
			stage_name: event.stage_name,
			kind: event.kind,
			payload: { sha: event.sha },
			idempotency_key: crypto.randomUUID(),
		},
	});
	return { status: reply.status, value: pipelines_ok_envelope(pipeline_ingest_response_wire).parse(reply.body).value };
};

export const approve = (h: WorkerdHandle, run_id: string, actor: string): Promise<Reply> =>
	call(h, "POST", `/runs/${run_id}/approve`, {
		body: { stage_name: "production", decision: "approved" },
		headers: human_headers(actor),
	});

export const redispatch = (h: WorkerdHandle, run_id: string, actor: string): Promise<Reply> =>
	call(h, "POST", `/runs/${run_id}/redispatch`, { body: {}, headers: human_headers(actor) });

/**
 * Poll a run until it reaches `status` (bounded) — only for transitions the
 * runtime drives on its own clock (DO alarms). Request-driven transitions
 * are asserted immediately after the response, never polled.
 */
export const wait_for_status = async (
	h: WorkerdHandle,
	run_id: string,
	status: z.infer<typeof pipeline_run_wire>["status"],
	timeout_ms: number,
): Promise<z.infer<typeof pipeline_run_wire>> => {
	const deadline = Date.now() + timeout_ms;
	let run = await get_run(h, run_id);
	while (run.status !== status && Date.now() < deadline) {
		await Bun.sleep(100);
		run = await get_run(h, run_id);
	}
	return run;
};

const vault_call = z.object({
	method: z.enum(["dispatch_workflow", "observability_query"]),
	input: z.unknown(),
	identity: z.unknown(),
	violation: z.string().nullable(),
	ok: z.boolean(),
});

export type VaultCall = z.infer<typeof vault_call>;

export const vault_calls = async (h: WorkerdHandle): Promise<VaultCall[]> => {
	const reply = await h.fetch_fixture(FAKE_VAULT, "/calls");
	expect(reply.status).toBe(200);
	const body: unknown = JSON.parse(reply.body);
	return z.array(vault_call).parse(body);
};

const dispatch_input = z.object({ inputs: z.object({ run_id: z.string() }).passthrough() }).passthrough();

/** Dispatch calls the fake vault saw for one run (its run_id rides in the workflow inputs). */
export const dispatches_for = async (h: WorkerdHandle, run_id: string): Promise<VaultCall[]> =>
	(await vault_calls(h)).filter(
		(c) => c.method === "dispatch_workflow" && dispatch_input.safeParse(c.input).data?.inputs.run_id === run_id,
	);

export const fail_next_dispatch = async (h: WorkerdHandle): Promise<void> => {
	const reply = await h.fetch_fixture(FAKE_VAULT, "/control/fail-next-dispatch", { method: "POST" });
	expect(reply.status).toBe(200);
};

/** Drive a fresh external run to `awaiting_approval`: create → CI staging report. */
export const run_awaiting_approval = async (h: WorkerdHandle, package_id: string): Promise<string> => {
	const run_id = await start_run(h, package_id);
	const staged = await ingest(h, run_id, { stage_name: "staging", kind: "deploy_completed", sha: SHA_A });
	expect(staged.value.tick).toBe("applied");
	expect((await get_run(h, run_id)).status).toBe("awaiting_approval");
	return run_id;
};
