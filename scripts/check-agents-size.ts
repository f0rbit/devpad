/**
 * Ratchet: AGENTS.md loads into every session, so it stays small. Detail lives in `.claude/skills/`.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const WORD_LIMIT = 4000;

export const count_words = (text: string): number => text.split(/\s+/).filter((word) => word !== "").length;

export const size_problem = (words: number): string | null =>
	words <= WORD_LIMIT
		? null
		: `AGENTS.md is ${words.toString()} words; the limit is ${WORD_LIMIT.toString()}. Move detail into the matching skill in .claude/skills/ and keep only what nearly every task needs.`;

if (import.meta.main) {
	const words = count_words(readFileSync(join(import.meta.dirname, "..", "AGENTS.md"), "utf8"));
	const problem = size_problem(words);
	if (problem === null) {
		process.stdout.write(`AGENTS.md: ${words.toString()}/${WORD_LIMIT.toString()} words.\n`);
	} else {
		process.stderr.write(`${problem}\n`);
		process.exit(1);
	}
}
