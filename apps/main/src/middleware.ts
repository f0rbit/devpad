import { defineMiddleware } from "astro:middleware";
import { resolveAuth } from "@devpad/core/ui/middleware";
import { buffer_html } from "@devpad/core/ui/buffer-html";
import type { APIContext, AstroCookieSetOptions, MiddlewareHandler, MiddlewareNext } from "astro";
import { error_route, is_error_signal } from "@/utils/error-page";

function verifyRequestOrigin(origin: string, allowed_hosts: string[]): boolean {
	if (!origin) return false;
	const origin_host = new URL(origin).host;
	return allowed_hosts.some((host) => host === origin_host);
}

const history_ignore = ["/api", "/favicon", "/images", "/public", "/_astro"];
const origin_ignore = ["/api"];

/**
 * Render the page; a null-body error signal (`rethrow`, guards) is rewritten
 * to the styled error page, keeping the original status exactly.
 */
async function render_page(context: APIContext, next: MiddlewareNext): Promise<Response> {
	const response = await next();
	if (!is_error_signal(context.request.method, context.url.pathname, response)) return response;
	context.locals.error_status = response.status;
	const page = await next(error_route(response.status));
	return new Response(page.body, { status: response.status, headers: page.headers });
}

const API_SERVER_BASE = process.env.PUBLIC_API_SERVER_URL?.replace("/api/v1", "") ?? "";

export const onRequest: MiddlewareHandler = defineMiddleware(async (context, next) => {
	if (context.request.method !== "GET") {
		const originHeader = context.request.headers.get("Origin");
		const rawHostHeader = context.request.headers.get("Host");
		const hostHeader = rawHostHeader?.split(",")[0]?.trim();

		const checks = [!originHeader, !hostHeader, !verifyRequestOrigin(originHeader ?? "", [hostHeader ?? ""])];
		const ignore = origin_ignore.find((p) => context.url.pathname.startsWith(p));
		if (checks.some((c) => c) && !ignore) {
			return new Response("Invalid origin", { status: 403 });
		}
	}

	if (context.request.method === "GET" && !history_ignore.find((p) => context.url.pathname.includes(p))) {
		const historyCookie = context.cookies.get("nav-history")?.value;
		let history: string[] = [];

		try {
			if (historyCookie) {
				const raw_history: unknown = JSON.parse(decodeURIComponent(historyCookie));
				history = raw_history as string[];
			}
		} catch (error) {
			// Corrupt nav-history cookie -- degrade to empty history, visibly.
			// SSR: no browser pulse here; console.error is the CF Workers Logs
			// channel (same precedent as island-boundary.tsx's SSR fallback).
			console.error("[middleware] nav-history cookie was not valid JSON, resetting history:", error);
			history = [];
		}

		if (context.url.searchParams.get("back") === "true") {
			history.pop();
		} else if (context.url.pathname !== history.at(-1)) {
			history.push(context.url.pathname);
		}

		if (history.at(-1) === "/") {
			history = [];
		} else if (history.length > 15) {
			history.shift();
		}

		if (history.length > 0) {
			context.cookies.set("nav-history", encodeURIComponent(JSON.stringify(history)), {
				path: "/",
				maxAge: 60 * 60 * 24,
				sameSite: "lax",
			});
		}

		context.locals.history = history;
	}

	context.locals.user = null;
	context.locals.session = null;

	const is_test_env = process.env.NODE_ENV === "test" || process.env.TEST_MODE === "enabled";
	const has_test_header = context.request.headers.get("X-Test-User") === "true";

	if (is_test_env && has_test_header) {
		context.locals.user = {
			id: "test-user-e2e",
			github_id: 0,
			name: "Test User",
			task_view: "list",
		};
		context.locals.session = { id: "test-session" };
		return buffer_html(() => render_page(context, next), { route: context.url.pathname });
	}

	const cookies = {
		get: (name: string) => context.cookies.get(name)?.value,
		set: (name: string, value: string, opts: AstroCookieSetOptions) => {
			context.cookies.set(name, value, opts);
		},
	};
	const result = await resolveAuth(context.request, cookies, API_SERVER_BASE);
	context.locals.user = result.user;
	context.locals.session = result.session;
	if (result.redirect) {
		return new Response(null, { status: 302, headers: { Location: result.redirect } });
	}

	return buffer_html(() => render_page(context, next), { route: context.url.pathname });
});
