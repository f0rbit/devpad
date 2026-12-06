import { ApiClient } from "@devpad/api";
import { CHECK_SESSION_SENTINEL } from "@devpad/schema/contracts";

const SESSION_SENTINELS = new Set(["injected", "verified"]);

type AstroLocals = {
	session: { id: string; authorization?: string } | null;
	runtime?: {
		env?: {
			internal_api?: { fetch: (request: Request, env: unknown, ctx: unknown) => Promise<Response> };
			API_URL?: string;
			[key: string]: unknown;
		};
		ctx?: { waitUntil: (promise: Promise<unknown>) => void; passThroughOnException: () => void };
	};
};

export function serverApiOrigin(locals: AstroLocals): string {
	const base_url = process.env.PUBLIC_API_SERVER_URL || locals.runtime?.env?.API_URL || "";
	return base_url.replace(/\/api\/v1\/?$/, "");
}

export function getServerApiClient(locals: AstroLocals): ApiClient {
	const runtime = locals.runtime;
	const api_app = runtime?.env?.internal_api;
	const base_url = process.env.PUBLIC_API_SERVER_URL || runtime?.env?.API_URL || "";

	if (!base_url) throw new Error("No API server URL available");

	const api_url = base_url.endsWith("/api/v1") ? base_url : `${base_url}/api/v1`;
	const session = locals.session;
	const default_headers: Record<string, string> = {};

	if (session && session.id === CHECK_SESSION_SENTINEL && typeof session.authorization === "string") {
		// phase 3 (task 3.4a) — the edge already introspected this Session
		// token before stamping `X-Auth-User`; forward it so the check
		// principal's SSR data fetches resolve to the check principal.
		default_headers.Authorization = session.authorization;
	} else if (session && session.id !== CHECK_SESSION_SENTINEL && !SESSION_SENTINELS.has(session.id)) {
		default_headers.Cookie = `auth_session=${session.id}`;
	}

	const custom_fetch = api_app
		? async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
				const request = new Request(input, init);
				const ctx = runtime.ctx ?? { waitUntil: () => {}, passThroughOnException: () => {} };
				return api_app.fetch(request, runtime.env, ctx);
			}
		: undefined;

	return new ApiClient({
		base_url: api_url,
		auth_mode: "cookie",
		credentials: "include",
		default_headers,
		custom_fetch,
	});
}
