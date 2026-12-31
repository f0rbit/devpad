/**
 * @module @devpad/cli/inbox/open
 *
 * Opens an inbox item's web page in the browser. The path comes from the
 * server, so only a same-origin http(s) URL is accepted, and it reaches the
 * opener as one argument, never through a shell.
 */

import { err, ok, try_catch, type Result } from "@f0rbit/corpus";
import type { Runner } from "./runtime.js";

/** `launcher` starts a process without waiting for it; `runner` waits. */
export type PageDeps = { base_url: string; platform: string; runner: Runner; launcher: Runner };

const parse_url = (input: string, base?: string): Result<URL, string> =>
	try_catch(
		() => new URL(input, base),
		() => `not a URL: ${input}`,
	);

export const page_url = (base_url: string, path: string): Result<string, string> => {
	const base = parse_url(base_url);
	if (!base.ok) return base;
	if (!path.startsWith("/")) return err(`refusing to open a path that is not server-relative: ${path}`);
	const url = parse_url(path, base.value.origin);
	if (!url.ok) return url;
	const web = url.value.protocol === "https:" || url.value.protocol === "http:";
	const credentials = url.value.username !== "" || url.value.password !== "";
	if (!web || credentials || url.value.origin !== base.value.origin) {
		return err(`refusing to open ${url.value.href}: not a page on ${base.value.origin}`);
	}
	return ok(url.value.href);
};

export const open_page = (path: string, deps: PageDeps): Result<void, string> => {
	const url = page_url(deps.base_url, path);
	if (!url.ok) return url;
	// macOS `open` returns at once; `xdg-open` can run as long as the browser it starts.
	const [opener, run] =
		deps.platform === "darwin" ? (["open", deps.runner] as const) : (["xdg-open", deps.launcher] as const);
	const ran = run([opener, url.value]);
	if (ran.exitCode !== 0) return err(`${opener} failed (${String(ran.exitCode)}): ${ran.stderr.trim() || url.value}`);
	return ok(undefined);
};
