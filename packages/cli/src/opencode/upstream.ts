/**
 * @module @devpad/cli/opencode/upstream
 *
 * The `/upstream` slash command's expansion (AD-17): a prompt that walks
 * the agent through filing an upstream issue with the devpad mirror —
 * write the body, call MCP `devpad_upstream_file` (or
 * `devpad upstream file`), and handle every typed outcome. Pure text; the
 * server part in `index.ts` delivers it via `ctx.session.prompt`.
 */

export type UpstreamArgs = {
	/** `owner/name` — the repo the issue is filed INTO. */
	target_repo: string | null;
	/** Free text after the repo token. */
	summary: string;
};

const REPO_TOKEN = /^([\w.-]+)\/([\w.-]+)$/;

/**
 * `/upstream owner/repo rest of summary` → repo + summary. A first token
 * that is not `owner/name` leaves the repo unset and treats the whole
 * input as the summary.
 */
export const parse_upstream_args = (text: string): UpstreamArgs => {
	const trimmed = text.trim();
	const tokens = trimmed === "" ? [] : trimmed.split(/\s+/);
	const first = tokens.at(0);
	const target_repo = first !== undefined && REPO_TOKEN.test(first) ? first : null;
	const summary = target_repo === null ? trimmed : tokens.slice(1).join(" ").trim();
	return { target_repo, summary };
};

const OUTCOMES = `Handle every outcome of the filing call:
- \`duplicates\` (CLI exit 2): the server found local mirror candidates (task, issue ref, similarity score). Read the candidate issues and tasks; if one IS this problem, attach to it with \`--attach owner/name#N\` instead of filing. File a genuinely new issue only with \`--force-new\`.
- \`repo_not_installed\` (CLI exit 3; body carries \`repo\` + \`install_url\`): the devpad GitHub App is not installed on the target repo. Show the install URL to the human and STOP — do not retry.
- \`filed_unlinked\` (CLI exit 4): the issue was created but the mirror/link step did not finish. Retry the SAME call once — it is idempotent and will complete the mirror.
- \`filed\`/\`attached\` (CLI exit 0): report the issue URL and the mirror task link.`;

const upstream_body = (args: UpstreamArgs, target_line: string): string => {
	const summary_line = args.summary === "" ? "(none given — derive it from the blocking work)" : args.summary;
	return `File an upstream issue in the dependency repo that is blocking work here, using the devpad file-upstream mirror.

${target_line}
Summary: ${summary_line}

Steps:

1. Investigate first, then write a CONCISE issue body with four sections — Problem, Evidence, Desired change, Acceptance. Evidence must be concrete: files, commands, observed vs expected behaviour. Do not paste large logs or dumps into the issue.
2. File it with the MCP tool \`devpad_upstream_file\` (preferred), or from the shell:
   \`devpad upstream file --repo ${args.target_repo ?? "<owner/name>"} --title "<title>" --body-file <file> [...consumer flags]\`
   Pick the consumer that reflects what this blocks: \`--task <task id>\` for a specific task, \`--project <id>\` for a whole project, or \`--from-repo <owner/name>\` for everything in this repo.
   Pick the completion timing: the default (\`--until closed\`) completes the mirror when the issue closes; use \`--until released\` for LIBRARY dependencies, whose mirror completes when the fix reaches the repo's next GitHub release, not at close.

${OUTCOMES}`;
};

export const upstream_prompt = (args: UpstreamArgs): string => {
	if (args.target_repo === null) {
		return [
			"File an upstream issue using the devpad file-upstream mirror.",
			"",
			"No target repo was given. Ask the human which dependency repo is blocked (owner/name), or derive it from the failing dependency, then restart with `/upstream <owner/name> <summary>`.",
			"",
			`Summary so far: ${args.summary === "" ? "(none)" : args.summary}`,
		].join("\n");
	}
	return upstream_body(args, `Target repo: ${args.target_repo}`);
};
