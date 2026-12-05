/**
 * @module worker/lib/session-introspector
 *
 * phase 3 (task 3.4a) — the `SessionIntrospector` Provider behind the
 * read-only `check` principal. Production wraps the orchestrator's
 * `PipelinesSessionEndpoint` RPC over the `PIPELINES_SESSIONS` service
 * binding; dev/tests inject the in-memory implementation via
 * `createApi`/`createUnifiedWorker`, because `c.env` is unavailable there.
 * The orchestrator owns the session secrets — the main worker never holds
 * `OIDC_SESSION_SIGNING_KEY` itself.
 *
 * Every failure shape is a typed `active: false` result, never a throw:
 * an unbound binding, an RPC error and a contract-violating response all
 * degrade to `introspector_unavailable`-class results that callers map
 * to 401.
 */
import { createLogger } from "@devpad/core/utils/logger";
import type { PipelinesSessionsBinding } from "@devpad/schema/bindings";
import { session_introspection_result, type SessionIntrospectionResult } from "@devpad/schema/contracts";
import { try_catch_async } from "@f0rbit/corpus";

const log = createLogger("worker.session-introspector");

export type SessionIntrospector = {
	introspect: (token: string) => Promise<SessionIntrospectionResult>;
};

export type InMemorySessionIntrospector = SessionIntrospector & {
	register: (token: string, result: SessionIntrospectionResult) => void;
	clear: () => void;
	readonly introspect_calls: number;
};

/** Used when the `PIPELINES_SESSIONS` binding is unbound. Callers map this to 401. */
export const unavailable_session_introspector: SessionIntrospector = {
	introspect: () => Promise.resolve({ active: false, reason: "introspector_unavailable" }),
};

export const rpc_session_introspector = (binding: PipelinesSessionsBinding): SessionIntrospector => ({
	introspect: async (token) => {
		const result = await try_catch_async(
			() => binding.introspect({ token }),
			(error) => (error instanceof Error ? error.message : String(error)),
		);
		if (!result.ok) {
			log.warn("session introspection RPC failed", { error: result.error });
			return { active: false, reason: "introspector_unavailable" };
		}
		const parsed = session_introspection_result.safeParse(result.value);
		if (!parsed.success) {
			log.warn("session introspection response failed the contract schema", {
				issues: parsed.error.issues.map((issue) => issue.path.map(String).join(".")),
			});
			return { active: false, reason: "introspector_invalid_response" };
		}
		return parsed.data;
	},
});

export const in_memory_session_introspector = (): InMemorySessionIntrospector => {
	const sessions = new Map<string, SessionIntrospectionResult>();
	let calls = 0;
	return {
		register: (token, result) => {
			sessions.set(token, result);
		},
		clear: () => {
			sessions.clear();
		},
		get introspect_calls() {
			return calls;
		},
		introspect: async (token) => {
			calls += 1;
			const result = sessions.get(token);
			return result ?? { active: false, reason: "unknown_session" };
		},
	};
};

let dev_introspector: InMemorySessionIntrospector | null = null;

/**
 * The dev/test singleton `dev.ts` wires into `createApi`. Tests import this
 * same instance to register sessions against the shared in-process server.
 */
export const dev_session_introspector = (): InMemorySessionIntrospector => {
	dev_introspector ??= in_memory_session_introspector();
	return dev_introspector;
};

/* ─── Short-lived isolate cache ──────────────────────────────────── */

const CACHE_TTL_MS = 60_000;

type CacheEntry = {
	result: SessionIntrospectionResult;
	expires_at_ms: number;
};

// Module scope = isolate scope on Workers, exactly the plan's "cached in
// the isolate". Keyed by token hash; the token itself never becomes a key
// or a log field.
const cache = new Map<string, CacheEntry>();

const token_hash = async (token: string): Promise<string> => {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
	return Array.from(new Uint8Array(digest))
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
};

/**
 * Cache the base introspector's ACTIVE answers for `min(60s, expires_at)`.
 * Inactive answers are never cached — a revoked session is refused on its
 * very next use.
 */
export const cached_introspect = async (
	base: SessionIntrospector,
	token: string,
): Promise<SessionIntrospectionResult> => {
	const key = await token_hash(token);
	const entry = cache.get(key);
	if (entry && entry.expires_at_ms > Date.now()) return entry.result;

	const result = await base.introspect(token);
	if (result.active) {
		const exp_ms = Date.parse(result.expires_at);
		const ttl_ms = Number.isFinite(exp_ms) ? Math.max(0, Math.min(CACHE_TTL_MS, exp_ms - Date.now())) : CACHE_TTL_MS;
		if (ttl_ms > 0) cache.set(key, { result, expires_at_ms: Date.now() + ttl_ms });
	}
	return result;
};

export const clear_introspection_cache = (): void => {
	cache.clear();
};
