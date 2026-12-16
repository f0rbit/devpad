/**
 * @module @devpad/cli/inbox/pick
 *
 * devpad-inbox (task 3.3, AD-15) — `devpad inbox pick`: an item picker that
 * reads the daemon's LOCAL state file only (no network; accept/dismiss/open
 * go through the task 3.2 deps). fzf when present (enter=open,
 * ctrl-a=accept, ctrl-d=dismiss via `--expect`), else a numbered prompt with
 * `o`/`a`/`d` actions.
 *
 * The item formatting and the fallback-prompt parsing are pure and
 * unit-tested; every side effect funnels through `InboxGlueDeps`.
 */

import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { err, ok, try_catch, try_catch_async, type Result } from "@f0rbit/corpus";
import { inbox_state_file, type InboxItem, type InboxItemKind, type InboxStateFile } from "@devpad/schema/inbox";
import { log_diag } from "../printer.js";
import { bun_glue_process, write_stdout, type InboxGlueDeps, type InboxGlueProcess } from "./deps.js";

/* ─── pure formatting (unit-tested) ───────────────────────────────── */

// Built from code points: a bundled CLI whose output starts with `// @bun` is re-read as Latin-1 by
// bun, so a literal non-ASCII character in published runtime strings prints as mojibake.
const cp = (code_point: number): string => String.fromCodePoint(code_point);
const DOT = cp(0xb7);
const DASH = cp(0x2014);

const KIND_GLYPHS: Record<InboxItemKind, string> = {
	unblocked: cp(0x25b6),
	issue_opened: cp(0x2295),
	issue_reopened: cp(0x21bb),
	needs_you: "!",
	shipped: cp(0x2713),
	unmapped_repo: "?",
};

const KIND_GLYPHS_ASCII: Record<InboxItemKind, string> = {
	unblocked: ">",
	issue_opened: "+",
	issue_reopened: "~",
	needs_you: "!",
	shipped: "=",
	unmapped_repo: "?",
};

export const kind_glyph = (kind: InboxItemKind, ascii: boolean): string =>
	(ascii ? KIND_GLYPHS_ASCII : KIND_GLYPHS)[kind];

/** Relative age of `changed_at` against `now` (ms epoch): `45s`, `3m`, `2h`, `9d`, `?`. */
export const format_age = (changed_at: string, now: number): string => {
	const ts = Date.parse(changed_at);
	if (Number.isNaN(ts)) return "?";
	const seconds = Math.max(0, Math.round((now - ts) / 1000));
	if (seconds < 60) return `${String(seconds)}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${String(minutes)}m`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${String(hours)}h`;
	return `${String(Math.floor(hours / 24))}d`;
};

export type FormatItemOptions = { ascii?: boolean; now?: number };

/** One picker line: `<glyph> <repo>#<n>|repo <title> · <project> · <age>`. */
export const format_inbox_item = (item: InboxItem, options: FormatItemOptions = {}): string => {
	const glyph = kind_glyph(item.kind, options.ascii ?? false);
	const age = format_age(item.changed_at, options.now ?? Date.now());
	if (item.kind === "unmapped_repo") {
		return `${glyph} ${item.repo} (${String(item.open_count)} open) ${DOT} unmapped ${DOT} ${age}`;
	}
	const task = item.task;
	const repo_part = "issue" in item ? `${item.issue.repo}#${String(item.issue.number)}` : (item.project?.repo ?? DASH);
	return `${glyph} ${repo_part} ${task.title} ${DOT} ${item.project?.slug ?? DASH} ${DOT} ${age}`;
};

/** Unicode glyphs unless every locale variable declines UTF-8 (safe default). */
export const should_use_ascii = (env: Record<string, string | undefined> = process.env): boolean => {
	const locale = `${env.LC_ALL ?? ""} ${env.LC_CTYPE ?? ""} ${env.LANG ?? ""}`.toUpperCase();
	return !locale.includes("UTF-8") && !locale.includes("UTF8");
};

/* ─── pure fallback-prompt parsing (unit-tested) ──────────────────── */

export type PickChoice = { action: "open" | "accept" | "dismiss"; index: number };

const ACTIONS: Record<string, PickChoice["action"]> = { o: "open", a: "accept", d: "dismiss" };

const bounded = (action: PickChoice["action"], index: number, max: number): Result<PickChoice, string> => {
	if (index < 1 || index > max) return err(`no item ${String(index)} - 1..${String(max)}`);
	return ok({ action, index });
};

/**
 * `2` → open item 2; `o2`/`2o` → open; `a3`/`3a` → accept; `d1`/`1d` →
 * dismiss; empty or `q` → quit (null). Out-of-range indexes are errors.
 */
export const parse_pick_choice = (input: string, max: number): Result<PickChoice | null, string> => {
	const trimmed = input.trim();
	if (trimmed === "" || trimmed === "q") return ok(null);
	const bare = /^(\d+)$/.exec(trimmed);
	const leading = /^([oad])(\d+)$/.exec(trimmed);
	const trailing = /^(\d+)([oad])$/.exec(trimmed);
	if (bare !== null) return bounded("open", Number(bare[1]), max);
	if (leading !== null) return bounded(ACTIONS[leading[1]], Number(leading[2]), max);
	if (trailing !== null) return bounded(ACTIONS[trailing[2]], Number(trailing[1]), max);
	return err(`type <n> to open, o<n>/a<n>/d<n> to act, or q to quit (got "${trimmed || "nothing"}")`);
};

/* ─── state file (schema-parsed, no network) ──────────────────────── */

const json_of = (raw: string): Result<unknown, string> =>
	try_catch(
		() => {
			const parsed: unknown = JSON.parse(raw);
			return parsed;
		},
		(e: unknown) => `state file is not JSON: ${String(e)}`,
	);

export const parse_state_file = (raw: string): Result<InboxStateFile, string> => {
	const parsed = json_of(raw);
	if (!parsed.ok) return err(parsed.error);
	const result = inbox_state_file.safeParse(parsed.value);
	if (!result.success) {
		const issues = result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ");
		return err(`state file schema mismatch: ${issues}`);
	}
	return ok(result.data);
};

const load_state = async (deps: InboxGlueDeps): Promise<Result<InboxStateFile, string>> => {
	const path = await deps.state_file_path();
	if (!path.ok) return err(path.error);
	const raw = await try_catch_async(
		() => readFile(path.value, "utf8"),
		(e: unknown) => `cannot read state file ${path.value}: ${String(e)}`,
	);
	if (!raw.ok) return err(raw.error);
	return parse_state_file(raw.value);
};

/* ─── the picker ──────────────────────────────────────────────────── */

const FZF_EXPECT_KEYS = ["ctrl-a", "ctrl-d"] as const;

export const prompt_fzf = async (
	lines: string[],
	proc: InboxGlueProcess,
): Promise<Result<PickChoice | null, string>> => {
	const run = await proc.run(
		[
			"fzf",
			`--expect=${FZF_EXPECT_KEYS.join(",")}`,
			"--no-multi",
			"--prompt",
			"inbox> ",
			"--header",
			"enter=open  ctrl-a=accept  ctrl-d=dismiss",
		],
		{ stdin: `${lines.join("\n")}\n` },
	);
	if (!run.ok) return err(run.error);
	if (run.value.code === 130) return ok(null);
	if (run.value.code !== 0) return err(`fzf exited with ${String(run.value.code)}`);
	// `--expect` prints the pressed key on its own line before the selection
	// (an empty line for plain enter); nothing selected → empty output.
	const trimmed = run.value.stdout.replace(/\n+$/, "");
	const parts = trimmed === "" ? [] : trimmed.split("\n");
	const selection = parts.length === 0 ? null : parts[parts.length - 1];
	if (selection === null) return ok(null);
	const index = lines.indexOf(selection) + 1;
	if (index < 1) return err("fzf returned a line that is not in the list");
	const key = parts.length >= 2 ? parts[parts.length - 2] : "";
	if (key === "ctrl-a") return ok({ action: "accept", index });
	if (key === "ctrl-d") return ok({ action: "dismiss", index });
	return ok({ action: "open", index });
};

const prompt_numbered = async (lines: string[]): Promise<Result<PickChoice | null, string>> => {
	if (!process.stdin.isTTY) {
		return err("no fzf on PATH and stdin is not a TTY - use `devpad inbox list` instead");
	}
	write_stdout("inbox:");
	lines.forEach((line, i) => {
		write_stdout(`  ${String(i + 1)}. ${line}`);
	});
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	const answer = await try_catch_async(
		() => rl.question("pick - <n> open | o<n> open | a<n> accept | d<n> dismiss | q quit\n> "),
		() => "",
	);
	rl.close();
	return parse_pick_choice(answer.ok ? answer.value : "", lines.length);
};

const describe_item = (item: InboxItem): string => {
	if (item.kind === "unmapped_repo") return `${item.repo} (${String(item.open_count)} open)`;
	return "issue" in item ? `${item.issue.repo}#${String(item.issue.number)}` : item.key;
};

const apply_choice = async (
	deps: InboxGlueDeps,
	choice: PickChoice,
	item: InboxItem,
): Promise<Result<void, string>> => {
	if (choice.action === "open") {
		const opened = await deps.open(item);
		if (!opened.ok) return err(`open ${describe_item(item)} failed: ${opened.error}`);
		write_stdout(`opened ${describe_item(item)}`);
		return ok(undefined);
	}
	const acked = choice.action === "accept" ? await deps.accept(item.key) : await deps.dismiss(item.key);
	if (!acked.ok) return err(`${choice.action} ${item.key} failed: ${acked.error}`);
	write_stdout(`${choice.action}ed ${describe_item(item)}`);
	return ok(undefined);
};

/**
 * One picker run. Reads the state file only; the network acks / open go
 * through `deps`. Returns an error for the caller to report — never sets
 * `process.exitCode` itself.
 */
export const run_pick = async (deps: InboxGlueDeps): Promise<Result<void, string>> => {
	const proc = deps.process ?? bun_glue_process();
	const state = await load_state(deps);
	if (!state.ok) return err(state.error);
	const items = state.value.items;
	if (items.length === 0) {
		write_stdout("inbox empty");
		return ok(undefined);
	}
	if (state.value.last_error !== null) {
		log_diag(`last poll failed - ${state.value.last_error}`);
	}
	const ascii = should_use_ascii();
	const lines = items.map((entry) => format_inbox_item(entry, { ascii }));
	const choice = (await proc.which("fzf")) === null ? await prompt_numbered(lines) : await prompt_fzf(lines, proc);
	if (!choice.ok) return err(choice.error);
	if (choice.value === null) return ok(undefined);
	// parse bounds the index to 1..items.length
	return apply_choice(deps, choice.value, items[choice.value.index - 1]);
};
