/**
 * @module schema/inbox/fence
 *
 * devpad-inbox (M2/M3, task 6.5) — the ONE untrusted-text fence shared by
 * the CLI's auto-mode session prompt and the opencode plugin's accept
 * prompt. Issue-derived text may appear in an agent prompt ONLY inside
 * this fence; a 4-backtick fence outranks the 3-backtick runs that can
 * occur inside the quoted text itself.
 */

/**
 * Fenced quote for untrusted text. Four backticks outrank the three
 * backticks that could appear in the quote itself; a run of four or more
 * backticks inside is broken up so the fence cannot be closed early.
 */
export const fence_untrusted = (text: string): string => {
	const safe = text.replace(/`{4,}/g, (run) => `${run.slice(0, 3)} ${run.slice(3)}`);
	return "````\n" + safe + "\n````";
};
