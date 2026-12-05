/**
 * @module @devpad/cli/output
 *
 * Shared output convention for every create/upsert command (#187):
 *
 * - human (default): stderr spinner/status, then `ID: <id>` plus detail
 *   lines on stdout
 * - `--json`: the full created object as JSON — the ONLY stdout output, so
 *   `devpad x create ... --json | jq .id` stays clean (spinner text already
 *   goes to stderr via ora)
 * - `--quiet`: only the created id on stdout, for `id=$(devpad tasks create
 *   ... --quiet)`
 */

import { err, ok, type Result } from "@f0rbit/corpus";
import chalk from "chalk";

export type CreatedOutputMode = "human" | "json" | "quiet";

export type CreatedOutputOptions = { json?: boolean; quiet?: boolean };

export const created_output_mode = (options: CreatedOutputOptions): Result<CreatedOutputMode, string> => {
	if (options.json === true && options.quiet === true) {
		return err("options --json and --quiet are mutually exclusive");
	}
	if (options.json === true) return ok("json");
	if (options.quiet === true) return ok("quiet");
	return ok("human");
};

export type CreatedOutput = {
	id: string;
	/** The full created object, printed verbatim in --json mode. */
	object: unknown;
	/** Extra human-mode detail lines printed under the ID line. */
	details?: string[];
};

export const print_created = (mode: CreatedOutputMode, output: CreatedOutput): void => {
	switch (mode) {
		case "quiet":
			console.log(output.id);
			return;
		case "json":
			console.log(JSON.stringify(output.object, null, 2));
			return;
		case "human":
			console.log(chalk.green(`ID: ${output.id}`));
			for (const line of output.details ?? []) console.log(chalk.green(line));
			return;
	}
};
