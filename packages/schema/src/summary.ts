export const SUMMARY_MAX_WORDS = 20;

export const SUMMARY_DESCRIBE = `One line, max ${String(SUMMARY_MAX_WORDS)} words; use description for anything longer.`;

export const DESCRIPTION_DESCRIBE = "Full detail. Anything longer than the one-line summary goes here.";

const words = (text: string): string[] => text.split(/\s+/).filter((word) => word !== "");

export const summary_word_count = (text: string): number => words(text).length;

export const summary_over_limit = (text: string): boolean => summary_word_count(text) > SUMMARY_MAX_WORDS;

export const clip_summary = (text: string): string =>
	summary_over_limit(text) ? `${words(text).slice(0, SUMMARY_MAX_WORDS).join(" ")}…` : text;

export const summary_limit_message = (text: string): string =>
	`summary is ${String(summary_word_count(text))} words; the limit is ${String(SUMMARY_MAX_WORDS)}. Put the detail in description.`;

/** The reason a summary write is refused, or null. An unchanged stored summary is grandfathered. */
export const summary_violation = (next: string | null | undefined, stored?: string | null): string | null => {
	if (next === null || next === undefined) return null;
	if (next === stored || !summary_over_limit(next)) return null;
	return summary_limit_message(next);
};
