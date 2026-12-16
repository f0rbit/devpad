import type { FileUpstreamDuplicateCandidate } from "@devpad/schema/inbox";

/**
 * Local dedupe for file_upstream (AD-14) — pure token-overlap scoring against
 * the caller-supplied candidate list. The service loads candidates from D1
 * (open, active, mirrored tasks in the target project, capped) with ZERO
 * GitHub calls; everything here is pure so the threshold semantics are
 * unit-testable on their own.
 */

export type MirrorCandidate = {
	task_id: string;
	title: string;
	body: string | null;
	repo: string;
	number: number;
};

/** A score at or above this counts as a duplicate answer — file nothing. */
export const DUPLICATE_SCORE_THRESHOLD = 0.6;

/** Tokens shorter than this carry no signal ("fix", "the" vs real nouns). */
const MIN_TOKEN_LENGTH = 3;

/** Title overlap carries most of the signal; body overlap only corroborates. */
const TITLE_WEIGHT = 0.7;
const BODY_WEIGHT = 0.3;

export const tokenize = (text: string): Set<string> =>
	new Set(
		text
			.toLowerCase()
			.split(/[^a-z0-9]+/)
			.filter((token) => token.length >= MIN_TOKEN_LENGTH),
	);

const jaccard = (a: Set<string>, b: Set<string>): number => {
	if (a.size === 0 || b.size === 0) return 0;
	let shared = 0;
	for (const token of a) if (b.has(token)) shared += 1;
	const union = a.size + b.size - shared;
	return shared / union;
};

export const score_duplicate = (
	title: string,
	body: string | null,
	candidate: { title: string; body: string | null },
): number => {
	const title_score = jaccard(tokenize(title), tokenize(candidate.title));
	const body_score = body !== null && candidate.body !== null ? jaccard(tokenize(body), tokenize(candidate.body)) : 0;
	return TITLE_WEIGHT * title_score + BODY_WEIGHT * body_score;
};

/** Candidates scoring at or above the threshold, best first. */
export const find_duplicates = (
	incoming: { title: string; body: string | null },
	candidates: MirrorCandidate[],
): FileUpstreamDuplicateCandidate[] =>
	candidates
		.map((candidate) => ({ candidate, score: score_duplicate(incoming.title, incoming.body, candidate) }))
		.filter((scored) => scored.score >= DUPLICATE_SCORE_THRESHOLD)
		.toSorted((a, b) => b.score - a.score)
		.map(({ candidate, score }) => ({
			task_id: candidate.task_id,
			title: candidate.title,
			issue: { type: "issue" as const, repo: candidate.repo, number: candidate.number },
			score,
		}));
