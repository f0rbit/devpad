import type { TaskIssueRead, UpstreamBlocker } from "@devpad/schema";

/**
 * Pure presentation helpers for the devpad-inbox chips (plan task 5.4, D1-B
 * and D4-B). No Solid, no clock — every "now" is injected by the caller so
 * renders stay deterministic and testable.
 */

/** An open upstream wait older than this turns the chip to the warning tone. */
export const UPSTREAM_STALE_DAYS = 14;

const DAY_MS = 24 * 60 * 60 * 1000;

export type IssueGlyphKind = "open" | "closed" | "not_planned" | "detached";

/** `not_planned` is closed + `state_reason === "not_planned"`; detached always wins. */
export const issue_glyph = (issue: TaskIssueRead): IssueGlyphKind => {
	if (issue.detached) return "detached";
	if (issue.state === "open") return "open";
	return issue.state_reason === "not_planned" ? "not_planned" : "closed";
};

/** Human state word for tooltips and canvas lines. */
export const issue_state_text = (issue: TaskIssueRead): string => {
	if (issue.detached) return "detached";
	if (issue.state === "open") return "open";
	return issue.state_reason === "not_planned" ? "not planned" : "closed";
};

/** `owner/repo#n · <state> · N comments`, or the detached note (AD-19's read shape). */
export const issue_tooltip = (issue: TaskIssueRead): string => {
	if (issue.detached) return "no longer synced";
	return `${issue.repo}#${String(issue.number)} · ${issue_state_text(issue)} · ${String(issue.comments)} comments`;
};

/**
 * `name#n` when the repo's owner matches the context (or is unknown — the
 * tooltip always carries the full ref), else the unambiguous `owner/name#n`.
 */
export const short_ref = (repo: string, number: number, context_owner: string | null): string => {
	const slash = repo.indexOf("/");
	if (slash === -1) return `${repo}#${String(number)}`;
	const owner = repo.slice(0, slash);
	const name = repo.slice(slash + 1);
	if (context_owner != null && owner !== context_owner) return `${repo}#${String(number)}`;
	return `${name}#${String(number)}`;
};

export type UpstreamTone = "info" | "warning";

export type UpstreamView = {
	/** Short ref (`ui#23`), what the chip prints. */
	ref: string;
	/** Full `owner/name#n`, what tooltips and canvas lines print. */
	full_ref: string;
	/** "awaiting release" | "Nd" (N ≥ 1) | "" — the part after the ref. */
	label: string;
	tone: UpstreamTone;
	/** Whole days since the blocks link was created — the staleness basis. */
	days: number;
	state_text: string;
	/** `open | closed | not_planned` — the glyph the canvas upstream line leads with. */
	glyph: UpstreamGlyph;
	/** The issue's GitHub url (canvas lines link straight out). */
	url: string;
};

export const upstream_days = (blocker: UpstreamBlocker, now: Date): number =>
	Math.floor((now.getTime() - new Date(blocker.linked_at).getTime()) / DAY_MS);

export type UpstreamGlyph = Exclude<IssueGlyphKind, "detached">;

/** Upstream blockers carry state/state_reason only — no detached case. */
export const upstream_glyph = (blocker: UpstreamBlocker): UpstreamGlyph =>
	blocker.state === "open" ? "open" : blocker.state_reason === "not_planned" ? "not_planned" : "closed";

/** Released-mode closed → "awaiting release" (info); open → info, warning at `UPSTREAM_STALE_DAYS`. */
export const upstream_view = (
	blocker: UpstreamBlocker,
	now: Date,
	context_owner: string | null = null,
): UpstreamView => {
	const days = upstream_days(blocker, now);
	const full_ref = `${blocker.repo}#${String(blocker.number)}`;
	const glyph = upstream_glyph(blocker);
	const state_text =
		blocker.state === "open" ? "open" : blocker.state_reason === "not_planned" ? "not planned" : "closed";
	if (blocker.state === "closed" && blocker.complete_on === "released") {
		return {
			ref: short_ref(blocker.repo, blocker.number, context_owner),
			full_ref,
			label: "awaiting release",
			tone: "info",
			days,
			state_text,
			glyph,
			url: blocker.url,
		};
	}
	return {
		ref: short_ref(blocker.repo, blocker.number, context_owner),
		full_ref,
		label: days >= 1 ? `${String(days)}d` : "",
		tone: blocker.state === "open" && days >= UPSTREAM_STALE_DAYS ? "warning" : "info",
		days,
		state_text,
		glyph,
		url: blocker.url,
	};
};
