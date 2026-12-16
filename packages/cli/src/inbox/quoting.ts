/**
 * @module @devpad/cli/inbox/quoting
 *
 * devpad-inbox (task 3.2, AD-15) — `{session}` / `{path}` template rendering.
 * Both placeholders are POSIX single-quoted before substitution, so repo or
 * workspace names containing spaces, quotes, `$`, backticks or semicolons
 * cannot inject into the generated shell command. Replacement happens in a
 * SINGLE pass over the template: a quoted value can never contain a
 * placeholder the same pass would then substitute (a session literally
 * named `{path}` stays a literal, inside quotes).
 */

export const shell_quote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

const apple_quote = (value: string): string =>
	`"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n")}"`;

export type CommandTemplateValues = { session: string; path: string };

export const render_command = (template: string, values: CommandTemplateValues): string =>
	template.replace(/\{(session|path)\}/g, (_match, key: string) =>
		key === "session" ? shell_quote(values.session) : shell_quote(values.path),
	);

/** AppleScript string literal for `display notification ... with title ...`. */
export const apple_string = apple_quote;
