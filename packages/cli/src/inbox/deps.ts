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
import type { InboxEntry } from "@devpad/schema/inbox";

/** A terminal held in raw mode, one key press at a time. */
export type InboxScreen = {
	write: (text: string) => void;
	/** The next key press, or null when `timeout_ms` passes first. A closed stdin reads as Ctrl-C. */
	key: (timeout_ms: number | null) => Promise<string | null>;
	/** Hand the terminal back (cooked mode, no listeners). */
	close: () => void;
};

export type InboxTerminal = {
	/** Both stdin and stdout are TTYs, so waiting for a key makes sense. */
	interactive: () => boolean;
	now: () => number;
	open: () => InboxScreen;
};

/** Spawned processes and the terminal for the glue (fzf detection + the picker itself). */
export type InboxGlueProcess = {
	terminal: InboxTerminal;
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
	/** Open an item: its workspace (machine config `open_command`), or a review's web page. */
	open: (item: InboxEntry) => Promise<Result<void, string>>;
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

const CTRL_C = String.fromCodePoint(3);

// The stream is paused between reads so typed keys stay buffered and the process can exit.
const read_key = (timeout_ms: number | null): Promise<string | null> =>
	new Promise((resolve) => {
		const done = (key: string | null): void => {
			clearTimeout(timer);
			process.stdin.off("data", on_data);
			process.stdin.off("end", on_end);
			process.stdin.pause();
			resolve(key);
		};
		const on_data = (chunk: Buffer): void => {
			done(chunk.toString("utf8"));
		};
		const on_end = (): void => {
			done(CTRL_C);
		};
		const timer =
			timeout_ms === null
				? undefined
				: setTimeout(() => {
						done(null);
					}, timeout_ms);
		process.stdin.on("data", on_data);
		process.stdin.on("end", on_end);
		process.stdin.resume();
	});

const tty_terminal: InboxTerminal = {
	interactive: () => process.stdin.isTTY && process.stdout.isTTY,
	now: () => Date.now(),
	open: () => {
		process.stdin.setRawMode(true);
		return {
			write: (text) => {
				process.stdout.write(text);
			},
			key: read_key,
			close: () => {
				process.stdin.setRawMode(false);
			},
		};
	},
};

/** The real runner: Bun.spawn wrapped in a Result, injectable for tests. */
export const bun_glue_process = (): InboxGlueProcess => ({
	terminal: tty_terminal,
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
