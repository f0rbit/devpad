/**
 * Fake vault for the workerd runtime harness (verification-hardening 4.3).
 *
 * Stands in for vault's `GitHubVault` / `CloudflareVault` named
 * entrypoints when an orchestrator suite binds `GITHUB` / `CLOUDFLARE` to it
 * (`start_workerd({ services })`). Every RPC call is validated against the
 * cross-repo contract schemas (`@devpad/schema/contracts`): a call outside
 * the contract is recorded as a `violation`, logged to stderr and answered
 * with vault's `invalid_input` error — never a fake success. Every answer
 * is itself parsed against the contract's result schema before it leaves.
 *
 * Test control (default `fetch`, driven from bun via `fetch_fixture`):
 *   GET  /calls                       → every recorded call, in order
 *   POST /control/fail-next-dispatch  → the next dispatch answers
 *                                        `upstream_error` (GitHub 503)
 *   POST /control/check-dispatch      → `{ input, identity }` runs the SAME
 *                                        contract check as the entrypoint
 *                                        and returns `{ violation }` without
 *                                        recording a call (negative control)
 *
 * Out of scope: vault's grant check against the orchestrator's GRANTS RPC.
 */
import { WorkerEntrypoint } from "cloudflare:workers";
import {
	cloudflare_observability_identity,
	cloudflare_observability_query_input_at,
	cloudflare_observability_result,
	dispatch_call_input,
	dispatch_identity,
	github_dispatch_result,
} from "@devpad/schema/contracts";
import { z } from "zod";

type Method = "dispatch_workflow" | "observability_query";

type RecordedCall = {
	method: Method;
	input: unknown;
	identity: unknown;
	violation: string | null;
	ok: boolean;
};

const state: { calls: RecordedCall[]; fail_next_dispatch: number } = { calls: [], fail_next_dispatch: 0 };

const describe_issues = (error: z.ZodError): string =>
	error.issues.map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`).join("; ");

/**
 * The contract check, shared by the RPC entrypoint and the
 * `/control/check-dispatch` probe so the probe exercises exactly what the
 * entrypoint enforces. Returns the violation, or null for an in-contract call.
 */
const dispatch_violation = (input: unknown, identity: unknown): string | null => {
	const parsed_input = dispatch_call_input.safeParse(input);
	if (!parsed_input.success) return describe_issues(parsed_input.error);
	const parsed_identity = dispatch_identity.safeParse(identity);
	return parsed_identity.success ? null : describe_issues(parsed_identity.error);
};

const contract_violation = (method: Method, input: unknown, identity: unknown, message: string) => {
	console.error(`[fake-vault] CONTRACT VIOLATION in ${method}: ${message}`);
	state.calls.push({ method, input, identity, violation: message, ok: false });
	return { ok: false, error: { kind: "invalid_input", message: `fake vault contract violation: ${message}` } } as const;
};

/** Answers leave through the contract's own result schema — the fake can't drift either. */
const checked = <T>(schema: z.ZodType<T>, method: Method, answer: unknown): T => {
	const parsed = schema.safeParse(answer);
	if (!parsed.success)
		throw new Error(`[fake-vault] ${method} answer breaks the contract: ${describe_issues(parsed.error)}`);
	return parsed.data;
};

export class GitHubVault extends WorkerEntrypoint {
	async dispatch_workflow(input: unknown, identity: unknown): Promise<z.infer<typeof github_dispatch_result>> {
		const violation = dispatch_violation(input, identity);
		if (violation !== null) return contract_violation("dispatch_workflow", input, identity, violation);

		if (state.fail_next_dispatch > 0) {
			state.fail_next_dispatch -= 1;
			state.calls.push({ method: "dispatch_workflow", input, identity, violation: null, ok: false });
			return checked(github_dispatch_result, "dispatch_workflow", {
				ok: false,
				error: { kind: "upstream_error", cause: { kind: "internal", status: 503, message: "fake GitHub 503" } },
			});
		}
		state.calls.push({ method: "dispatch_workflow", input, identity, violation: null, ok: true });
		return checked(github_dispatch_result, "dispatch_workflow", { ok: true, value: { dispatched: true } });
	}
}

export class CloudflareVault extends WorkerEntrypoint {
	async observability_query(
		input: unknown,
		identity: unknown,
	): Promise<z.infer<typeof cloudflare_observability_result>> {
		const query_schema = cloudflare_observability_query_input_at(new Date());
		const parsed_input = query_schema.safeParse(input);
		if (!parsed_input.success)
			return contract_violation("observability_query", input, identity, describe_issues(parsed_input.error));
		const parsed_identity = cloudflare_observability_identity.safeParse(identity);
		if (!parsed_identity.success)
			return contract_violation("observability_query", input, identity, describe_issues(parsed_identity.error));
		state.calls.push({ method: "observability_query", input, identity, violation: null, ok: true });
		return checked(cloudflare_observability_result, "observability_query", {
			ok: true,
			value: { script: parsed_input.data.script, since: parsed_input.data.since, exception_count: 0, samples: [] },
		});
	}
}

const check_body_schema = z.object({ input: z.unknown(), identity: z.unknown() });

export default {
	async fetch(request: Request): Promise<Response> {
		const { pathname } = new URL(request.url);
		if (request.method === "GET" && pathname === "/calls") return Response.json(state.calls);
		if (request.method === "POST" && pathname === "/control/fail-next-dispatch") {
			state.fail_next_dispatch += 1;
			return Response.json({ fail_next_dispatch: state.fail_next_dispatch });
		}
		if (request.method === "POST" && pathname === "/control/check-dispatch") {
			const body: unknown = await request.json();
			const parsed = check_body_schema.safeParse(body);
			if (!parsed.success) return Response.json({ error: "body must be { input, identity }" }, { status: 400 });
			return Response.json({ violation: dispatch_violation(parsed.data.input, parsed.data.identity) });
		}
		return Response.json({ error: `fake vault: no control route ${request.method} ${pathname}` }, { status: 404 });
	},
};
