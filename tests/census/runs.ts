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

/** A visible primary button inside the first viewport, as `find_primaries` reports it from the page. */
export type PrimaryButton = {
	/** Visible text (or aria-label), for the problem message. */
	label: string;
	/** `page`, or the open modal/dialog it sits in — a modal is its own view with its own primary. */
	view: string;
	/** Shared by primaries that are the same action repeated in sibling rows/cards; null when the button is one of a kind. */
	repeat_key: string | null;
};

/**
 * The distinct primary decisions per view: a row/card action repeated down a
 * list (one `repeat_key`) is one decision however many rows show it.
 */
export const primary_decisions = (primaries: readonly PrimaryButton[]): Map<string, string[]> => {
	const views = new Map<string, Map<string, string>>();
	for (const [index, primary] of primaries.entries()) {
		const decisions = views.get(primary.view) ?? new Map<string, string>();
		const key = primary.repeat_key ?? `single:${String(index)}`;
		if (!decisions.has(key)) decisions.set(key, primary.label);
		views.set(primary.view, decisions);
	}
	return new Map([...views].map(([view, decisions]) => [view, [...decisions.values()]]));
};

/** One primary per view (the page, and each open modal on its own). */
export const primary_problem = (primaries: readonly PrimaryButton[], label: string): string | null => {
	const crowded = [...primary_decisions(primaries)].filter(([, decisions]) => decisions.length > 1);
	if (crowded.length === 0) return null;
	const detail = crowded
		.map(([view, decisions]) => `${view}: ${decisions.map((text) => `"${text}"`).join(", ")}`)
		.join("; ");
	return `${label}: more than one primary button in the first viewport — ${detail}`;
};
