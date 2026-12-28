/**
 * @module worker/lib/upstream-url
 *
 * The one way to build a URL for a request the worker sends upstream with
 * its own bearer token. The path is given as segments, never as a string:
 * the request must reach exactly the route whose access was checked.
 */

import { err, ok, type Result } from "@f0rbit/corpus";

export type UpstreamPathError = { kind: "invalid_upstream_path"; path: string };

/** An id may contain a separator (`@scope/name`), but no part of it may be empty or a dot segment. */
const is_safe_segment = (segment: string): boolean =>
	segment.split(/[\\/]/).every((part) => part !== "" && part !== "." && part !== "..");

export const upstream_url = (base: string, segments: readonly string[]): Result<URL, UpstreamPathError> => {
	const refused = (): Result<URL, UpstreamPathError> =>
		err({ kind: "invalid_upstream_path", path: `/${segments.join("/")}` });
	if (!segments.every(is_safe_segment)) return refused();

	const trimmed_base = base.replace(/\/+$/, "");
	const root = new URL(trimmed_base);
	const path = segments.map((segment) => encodeURIComponent(segment)).join("/");
	const url = new URL(`${trimmed_base}/${path}`);
	const expected = `${root.pathname.replace(/\/+$/, "")}/${path}`;

	const exact = url.origin === root.origin && url.pathname === expected && url.search === "" && url.hash === "";
	return exact ? ok(url) : refused();
};
