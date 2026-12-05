/**
 * Buffered SSR for the Astro apps (verification-hardening 3.8a).
 *
 * Astro streams page HTML, so a render throw mid-stream truncates the
 * response with HTTP 200 -- invisible to status monitoring (production
 * incident: StageGate threw during SSR and the run-detail page just stopped
 * mid-HTML). This helper awaits the FULL text/html body inside a Result
 * before responding: a read failure becomes an explicit 500 page carrying
 * `data-testid="render-error"`, logged through console.error (the channel
 * CF Workers Logs captures during SSR).
 *
 * Only `text/html` responses are buffered -- redirects, JSON, assets and API
 * routes pass through untouched (same Response object, body unconsumed).
 */
import { try_catch_async } from "@f0rbit/corpus";

export type BufferHtmlContext = {
	/** Route the request is for, logged with the failure. */
	route: string;
	/** Optional request id from the caller's observability context. */
	request_id?: string;
};

const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([204, 205, 304]);

const RENDER_ERROR_PAGE =
	'<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Render error</title></head><body><div data-testid="render-error">This page failed to render.</div></body></html>';

const is_html_response = (response: Response): boolean =>
	(response.headers.get("content-type") ?? "").startsWith("text/html");

const buffered_headers = (source: Headers): Headers => {
	const headers = new Headers(source);
	headers.delete("content-length");
	return headers;
};

const error_message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export const buffer_html = async (next: () => Promise<Response>, context: BufferHtmlContext): Promise<Response> => {
	const response = await next();
	if (!is_html_response(response) || NULL_BODY_STATUSES.has(response.status)) return response;

	const body = await try_catch_async(
		() => response.text(),
		(error) => error,
	);
	if (!body.ok) {
		const attrs = { route: context.route, request_id: context.request_id };
		console.error(`[ssr] page render failed: ${error_message(body.error)}`, attrs);
		return new Response(RENDER_ERROR_PAGE, {
			status: 500,
			headers: { "content-type": "text/html; charset=utf-8" },
		});
	}

	return new Response(body.value, {
		status: response.status,
		statusText: response.statusText,
		headers: buffered_headers(response.headers),
	});
};
