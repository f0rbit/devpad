/**
 * @module @devpad/cli/inbox/deps
 *
 * devpad-inbox (task 3.3, AD-15) — the seam between the published glue
 * (`devpad inbox tmux` / `devpad inbox pick`, this task) and the machine-side
 * pieces task 3.2 owns (state-file helpers, accept/dismiss/open). Task 3.2
 * calls `register_inbox_glue_commands(inbox_cmd, deps)` with these; nothing
 * here imports 3.2's files.
 */

import { try_catch_async, type Result } from "@f0rbit/corpus";
import type { InboxItem } from "@devpad/schema/inbox";

/** Spawned processes for the glue (fzf detection + the picker itself). */
export type InboxGlueProcess = {
	/** Absolute path of an executable on PATH, or null when absent. */
	which: (name: string) => Promise<string | null>;
	/**
	 * Spawn argv, optionally feeding stdin. A non-zero exit is `ok` with the
	 * code (the caller interprets it); only spawn failures are `err`.
	 */
	run: (argv: string[], options?: { stdin?: string }) => Promise<Result<{ stdout: string; code: number }, string>>;
};

export type InboxGlueDeps = {
	/** Absolute path of the daemon's state file (task 3.2's helper). */
	state_file_path: () => Promise<Result<string, string>>;
	/** Open an item's workspace (machine config `open_command`). */
	open: (item: InboxItem) => Promise<Result<void, string>>;
	/** `devpad inbox accept <key>` — the network ack. */
	accept: (key: string) => Promise<Result<void, string>>;
	/** `devpad inbox dismiss <key>` — the network ack. */
	dismiss: (key: string) => Promise<Result<void, string>>;
	/** Spawned processes; injectable for tests. Default: `bun_glue_process()`. */
	process?: InboxGlueProcess;
};

/** User-facing stdout line (no `console.*` — the lint override list is closed). */
export const write_stdout = (text: string): void => {
	process.stdout.write(`${text}\n`);
};

/** The real runner: Bun.spawn wrapped in a Result, injectable for tests. */
export const bun_glue_process = (): InboxGlueProcess => ({
	which: (name) => Promise.resolve(Bun.which(name)),
	run: (argv, options) =>
		try_catch_async(
			async () => {
				const child = Bun.spawn(argv, {
					stdin: options?.stdin === undefined ? "ignore" : new Blob([options.stdin]),
					stdout: "pipe",
					stderr: "pipe",
				});
				const stdout = await new Response(child.stdout).text();
				const code = await child.exited;
				return { stdout, code };
			},
			(e: unknown) => `spawning ${argv[0] ?? "?"} failed: ${String(e)}`,
		),
});
