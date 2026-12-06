/**
 * bun-test network guard.
 *
 * `bunfig.toml` preloads this module before every test file, ahead of
 * `tests/integration/setup.ts`. It wraps the GLOBAL `fetch` so a request can
 * only leave the test process for a loopback host (`localhost`, `*.localhost`,
 * `127.0.0.1`, `::1`) or a reserved, never-routable TLD (`*.invalid`,
 * `*.test`). Anything else rejects with
 * `network_guard: blocked outbound request to <host> — tests must be hermetic`.
 *
 * Why: fixtures AND a developer's `.env` both put real hosts into `process.env`,
 * and a no-op `waitUntil` does not stop a telemetry client from flushing. The
 * worker's env-schema test once built a production-shaped env (real pulse host
 * + ingest key) and posted a 4-event burst to production pulse on every run.
 *
 * In scope: bun's own `fetch` -- the integration server, `ApiClient`, octokit,
 * jose and the pulse client all go through it. Out of scope: a `fetch` a test
 * injects itself (only the global is wrapped) and traffic that never passes
 * through bun -- workerd/Miniflare, wrangler and spawned subprocesses.
 *
 * Escape hatch for a test that deliberately needs the network (none exist
 * today): `DEVPAD_TEST_ALLOW_NETWORK=1 bun test ...`, or set the variable
 * around a single call in a `try`/`finally`. It is read per request, so both
 * work.
 */

const LOOPBACK_ADDRESSES = ["127.0.0.1", "::1"];
const ALLOWED_HOST_LABELS = ["localhost", "invalid", "test"];
const NETWORK_SCHEMES = ["http:", "https:"];

/** Read per request, so the escape hatch works process-wide and around a single call. */
export const network_guard_enabled = (): boolean => process.env.DEVPAD_TEST_ALLOW_NETWORK !== "1";

const is_allowed_host = (hostname: string): boolean => {
	// `new URL` keeps the brackets on an IPv6 hostname and a trailing root dot.
	const host = hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
	if (LOOPBACK_ADDRESSES.includes(host)) return true;
	return ALLOWED_HOST_LABELS.some((label) => host === label || host.endsWith(`.${label}`));
};

/**
 * The host a request to `url` must not leave the process for, or null when the
 * request is allowed. A URL bun's own `fetch` could not parse throws here too.
 */
export const blocked_host = (url: string): string | null => {
	const { protocol, hostname } = new URL(url);
	if (!NETWORK_SCHEMES.includes(protocol)) return null;
	return is_allowed_host(hostname) ? null : hostname;
};

const blocked_message = (host: string): string =>
	`network_guard: blocked outbound request to ${host} — tests must be hermetic`;

const url_of = (input: string | URL | Request): string => {
	if (typeof input === "string") return input;
	if (input instanceof URL) return input.href;
	return input.url;
};

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Wraps one fetch implementation in the guard. Pure, so it works on a test's fake too. */
export function guard_fetch(fetch_impl: FetchLike): FetchLike {
	return async (input, init) => {
		if (network_guard_enabled()) {
			const host = blocked_host(url_of(input));
			if (host !== null) throw new Error(blocked_message(host));
		}
		return fetch_impl(input, init);
	};
}

let is_installed = false;

/** Wraps `globalThis.fetch` once per process; a second call is a no-op. */
export const install_network_guard = (): void => {
	if (is_installed) return;
	const original = globalThis.fetch;
	// `Object.assign` keeps bun's extra members on `fetch` (e.g. `preconnect`).
	globalThis.fetch = Object.assign(guard_fetch(original), original);
	is_installed = true;
};

install_network_guard();
