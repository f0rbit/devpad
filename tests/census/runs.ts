/**
 * Pure census bookkeeping (ui-system 4.0): which run dirs to prune, which
 * `latest*` link a run repoints, and whether a page is taller than its content.
 */

/** Run dirs are ISO stamps with `:`/`.` → `-` (`2026-12-09T08-15-02-123Z`), so name order is time order. */
const RUN_DIR = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/;

export const is_run_dir = (name: string): boolean => RUN_DIR.test(name);

/**
 * The run dirs to delete: everything but the newest `keep` runs and the targets
 * of the `latest*` links (a full run stays reachable through `latest` however
 * many check runs come after it).
 */
export const runs_to_prune = (names: readonly string[], keep: number, protect: ReadonlySet<string>): string[] => {
	const runs = names.filter(is_run_dir).toSorted().toReversed();
	return runs.slice(Math.max(0, keep)).filter((name) => !protect.has(name));
};

/** `latest` = newest full screenshot run, `latest-partial` = newest `--only` run, `latest-check` = newest `--check` run. */
export type LatestLink = "latest" | "latest-partial" | "latest-check";

export const LATEST_LINKS: readonly LatestLink[] = ["latest", "latest-partial", "latest-check"];

export const latest_link_for = (run: { check: boolean; only: readonly string[] | null }): LatestLink => {
	if (run.check) return "latest-check";
	return run.only === null ? "latest" : "latest-partial";
};

/**
 * The document runs this far below its last visible content (px). A gap bigger
 * than `HEIGHT_EXCESS_LIMIT_PX` is invisible overflow — e.g. a visually-hidden
 * `<table>` growing the scrollable area by thousands of pixels.
 */
export const HEIGHT_EXCESS_LIMIT_PX = 400;

export const height_excess = (m: { scroll_height: number; content_bottom: number; viewport_height: number }): number =>
	Math.max(0, Math.round(m.scroll_height - Math.max(m.content_bottom, m.viewport_height)));

export const too_tall = (excess: number): boolean => excess > HEIGHT_EXCESS_LIMIT_PX;

/** iPhone 12–15 CSS width + 1px of rounding slack. */
export const MOBILE_MAX_SCROLL_WIDTH = 391;

export type OverflowCulprit = { selector: string; right: number };

type OverflowShot = { state: string | null; mobile: boolean; scroll_width: number };

/**
 * A mobile page shot wider than the device. There is no allowlist (ui-system
 * phase 5): every overflowing page fails `--check`. State shots (an open
 * modal, a zoomed canvas) are exempt — they are not the page's layout.
 */
export const overflows = (shot: OverflowShot): boolean =>
	shot.state === null && shot.mobile && shot.scroll_width > MOBILE_MAX_SCROLL_WIDTH;

export const overflow_problem = (
	shot: OverflowShot & { overflow_culprit: OverflowCulprit | null },
	label: string,
): string | null => {
	if (!overflows(shot)) return null;
	const culprit =
		shot.overflow_culprit === null
			? ""
			: ` — widest: ${shot.overflow_culprit.selector} (right ${String(shot.overflow_culprit.right)})`;
	return `${label}: mobile scrollWidth ${String(shot.scroll_width)} > ${String(MOBILE_MAX_SCROLL_WIDTH)}${culprit}`;
};
