/**
 * Error pages for the main app. A page signals an error by returning a
 * null-body `Response` with an error status (`rethrow`, the `getProject`
 * guard, a bare `new Response(null, { status: 401 })`); the middleware then
 * rewrites the request to the matching error page and keeps the status. So
 * every error answer is a full styled document, never raw text or a 200.
 */

export type ErrorCopy = { label: string; title: string; description: string };

const ERROR_COPY: Readonly<Partial<Record<number, ErrorCopy>>> = {
	400: {
		label: "bad request",
		title: "that request didn't look right",
		description: "Something in the link or form was invalid. Go back and try again.",
	},
	401: {
		label: "sign in required",
		title: "sign in to continue",
		description: "devpad uses your GitHub account. Nothing is posted on your behalf.",
	},
	403: {
		label: "forbidden",
		title: "you don't have access to this",
		description: "This page belongs to another account.",
	},
	404: {
		label: "not found",
		title: "this page doesn't exist",
		description: "The link may be old, or the project may have been renamed.",
	},
	409: {
		label: "conflict",
		title: "this changed while you were looking",
		description: "Someone else updated it first. Reload to see the latest version.",
	},
};

const CLIENT_ERROR: ErrorCopy = {
	label: "request failed",
	title: "devpad couldn't do that",
	description: "The request was rejected. Go back and try again.",
};

const SERVER_ERROR: ErrorCopy = {
	label: "something went wrong",
	title: "devpad couldn't load this page",
	description: "A service behind this page failed. Try again in a moment.",
};

export const error_copy = (status: number): ErrorCopy =>
	ERROR_COPY[status] ?? (status >= 500 ? SERVER_ERROR : CLIENT_ERROR);

/** The page that renders `status`: 401 has its own page; every other status renders through the 404 page. */
export const error_route = (status: number): "/401" | "/404" => (status === 401 ? "/401" : "/404");

/**
 * Whether a page's response is an error signal the middleware should render
 * as an error page: a GET/HEAD page request (not `/api`) answered with an
 * error status and no body. A body means the page rendered its own content.
 */
export const is_error_signal = (method: string, pathname: string, response: Response): boolean =>
	(method === "GET" || method === "HEAD") &&
	!pathname.startsWith("/api/") &&
	response.status >= 400 &&
	response.body === null;
