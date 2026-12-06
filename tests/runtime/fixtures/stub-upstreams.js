// Upstream stubs for the workerd runtime harness (tests/runtime/workerd.ts).
//
// One Worker standing in for every platform service the two devpad Workers
// bind to: the orchestrator's `PipelinesSessionEndpoint` (main worker's
// PIPELINES_SESSIONS) and vault's `CloudflareVault` / `GitHubVault` named
// entrypoints plus the default-export fetchers (ANTHROPIC, PULSE). Every stub
// answers with the contract's typed "not available" shape — never a fake
// success — so a test that needs real upstream behaviour has to bind its own
// fixture (task 4.3's fake vault), not lean on these.
import { WorkerEntrypoint } from "cloudflare:workers";

const unavailable = (message) => ({ ok: false, error: { kind: "upstream_error", message } });

export class PipelinesSessionEndpoint extends WorkerEntrypoint {
	async introspect() {
		return { active: false, reason: "runtime harness stub: no orchestrator bound" };
	}
}

export class CloudflareVault extends WorkerEntrypoint {
	async observability_query() {
		return unavailable("runtime harness stub: no vault bound");
	}
}

export class GitHubVault extends WorkerEntrypoint {
	async dispatch_workflow() {
		return { ok: false, error: { kind: "grant_check_failed", message: "runtime harness stub: no vault bound" } };
	}
}

export default {
	async fetch() {
		return Response.json({ error: "runtime harness stub: upstream not bound" }, { status: 503 });
	},
};
