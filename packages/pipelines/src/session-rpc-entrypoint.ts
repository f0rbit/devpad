/**
 * @module pipelines/session-rpc-entrypoint
 *
 * The Cloudflare Worker shell for the session-introspection RPC
 * (verification-hardening 3.3, decision D3). The main Worker binds
 * this class via `services[].entrypoint = "PipelinesSessionEndpoint"`
 * (`PIPELINES_SESSIONS`) and calls `introspect(token)` to resolve a
 * `Session <jwt>` authorization header without ever holding
 * `OIDC_SESSION_SIGNING_KEY`.
 *
 * Kept in its own file because the `cloudflare:workers` import is only
 * resolvable inside a real Worker bundle; isolating it lets
 * `session-introspect.ts` (the pure service + types) remain importable
 * from bun-native tests — same split as `grants-rpc.ts` /
 * `grants-rpc-entrypoint.ts`.
 */

import { WorkerEntrypoint } from "cloudflare:workers";
import { is_operator_session, parse_operator_ids } from "@devpad/core/services/pipelines";
import { createD1Database } from "@devpad/schema/database/d1";
import type { SessionIntrospectionInput, SessionIntrospectionResult } from "@devpad/schema/contracts";
import type { PipelineEnv } from "./bindings";
import { make_session_signer } from "./providers/session-signer";
import { introspect_session, type PipelinesSessionsRPC, type SessionIntrospector } from "./session-introspect";

export class PipelinesSessionEndpoint extends WorkerEntrypoint<PipelineEnv> implements PipelinesSessionsRPC {
	private introspector_cached: SessionIntrospector | null = null;

	private get introspector(): SessionIntrospector {
		if (this.introspector_cached !== null) return this.introspector_cached;
		this.introspector_cached = make_session_signer(this.env);
		return this.introspector_cached;
	}

	async introspect(input: SessionIntrospectionInput): Promise<SessionIntrospectionResult> {
		const db = createD1Database(this.env.DB);
		const operators = parse_operator_ids(this.env.PIPELINES_OPERATOR_IDS);
		return introspect_session(this.introspector, input.token, (claims) =>
			is_operator_session(db, operators, { trust_policy_id: claims.trust_policy_id, subject: claims.oidc.sub }),
		);
	}
}
