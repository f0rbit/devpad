// Session-introspection bridge for the workerd runtime harness.
//
// Stands in for the orchestrator's `PipelinesSessionEndpoint` named
// entrypoint (the main Worker's PIPELINES_SESSIONS binding) when a test
// supplies `start_workerd({ session_introspector })`: each `introspect(input)`
// RPC is forwarded verbatim to the bun-side `HOST` service binding, whose
// answer is returned unchanged — the main Worker still contract-parses it.
import { WorkerEntrypoint } from "cloudflare:workers";

export class PipelinesSessionEndpoint extends WorkerEntrypoint {
	async introspect(input) {
		const res = await this.env.HOST.fetch("http://host.invalid/introspect", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(input),
		});
		return res.json();
	}
}

export default {
	async fetch() {
		return Response.json({ error: "session bridge: RPC only" }, { status: 404 });
	},
};
