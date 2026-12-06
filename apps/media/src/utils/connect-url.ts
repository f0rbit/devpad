/**
 * Connect-start URLs for the media OAuth flow. The host MUST be the devpad
 * API host (the worker's `API_URL`, e.g. https://devpad.tools in prod) — the
 * connect route sets its nonce cookie host-only on that host and GitHub calls
 * back on `${API_URL}/api/auth/platforms/github/callback`, so starting the
 * flow on the media host fails the nonce check.
 *
 * Mount point: `packages/worker/src/index.ts` mounts the media auth routes at
 * `/api/auth/platforms` — keep this constant in sync with it.
 */
export const MEDIA_CONNECT_PATH = "/api/auth/platforms";

export type ConnectPlatform = "github" | "reddit" | "twitter";

export function connectUrl(platform: ConnectPlatform, profileId: string, host: string): string {
	const origin = host.replace(/\/+$/, "");
	return `${origin}${MEDIA_CONNECT_PATH}/${platform}?profile_id=${encodeURIComponent(profileId)}`;
}
