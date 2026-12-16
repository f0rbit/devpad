/**
 * GitHub-repo URL helpers shared by the inbox UI (task 5.6, D8-A).
 *
 * DOM-free on purpose: `bun test` resolves `solid-js` to its SSR build
 * (no `jsxDEV`), so any module the unit tests import must not contain JSX.
 */
export const repo_of_url = (url: string | null | undefined): string | null => {
	if (!url) return null;
	const segments = url.split("/").filter((segment) => segment !== "");
	// A bare origin (`https://github.com`) has no repo part: scheme + host only.
	return segments.length < 4 ? null : segments.slice(-2).join("/");
};
