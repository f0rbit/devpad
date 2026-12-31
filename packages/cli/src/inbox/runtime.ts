/**
 * @module @devpad/cli/inbox/runtime
 *
 * devpad-inbox (task 3.2, AD-15) — the machine seams everything else takes
 * as parameters: the directory environment, a small SYNC filesystem facade
 * (the daemon's state writes must be atomic rename-over), and a process
 * runner. Real implementations live beside in-memory versions so tests
 * inject everything and never touch the real filesystem outside their own
 * temp dirs.
 */

import { spawn } from "node:child_process";
import * as node_fs from "node:fs";
import { err, format_error, ok, try_catch, type Result } from "@f0rbit/corpus";
import { log_diag } from "../printer.js";

/* ─── directory environment ───────────────────────────────────────── */

export type DirEnv = { HOME: string; XDG_CONFIG_HOME?: string; XDG_STATE_HOME?: string };

export const env_from_process = (): DirEnv => ({
	HOME: process.env.HOME ?? "",
	XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
	XDG_STATE_HOME: process.env.XDG_STATE_HOME,
});

/* ─── filesystem facade ───────────────────────────────────────────── */

export type FsError = { kind: "not_found" | "io"; message: string };

export type FsLike = {
	read_text: (path: string) => Result<string, FsError>;
	write_text: (path: string, text: string) => Result<void, FsError>;
	rename: (from: string, to: string) => Result<void, FsError>;
	mkdir_p: (dir: string) => Result<void, FsError>;
	remove: (path: string) => Result<void, FsError>;
	exists: (path: string) => boolean;
	is_dir: (path: string) => boolean;
	/** Canonical path with every symlink resolved; `not_found` when nothing is there. */
	realpath: (path: string) => Result<string, FsError>;
};

const fs_error_of = (error: unknown, path: string): FsError => {
	const message = format_error(error);
	return message.includes("ENOENT")
		? { kind: "not_found", message: `${path} not found` }
		: { kind: "io", message: `${path}: ${message}` };
};

const node_result = <T>(path: string, run: () => T): Result<T, FsError> =>
	try_catch(run, (error: unknown) => fs_error_of(error, path));

export const real_fs: FsLike = {
	read_text: (path) => node_result(path, () => node_fs.readFileSync(path, "utf8")),
	write_text: (path, text) =>
		node_result(path, (): void => {
			node_fs.writeFileSync(path, text, { mode: 0o600 });
		}),
	rename: (from, to) =>
		node_result(to, () => {
			node_fs.renameSync(from, to);
		}),
	mkdir_p: (dir) =>
		node_result(dir, (): void => {
			node_fs.mkdirSync(dir, { recursive: true });
		}),
	remove: (path) => {
		if (!real_fs.exists(path)) return ok(undefined);
		return node_result(path, () => {
			node_fs.rmSync(path, { force: true });
		});
	},
	exists: (path) => node_fs.existsSync(path),
	is_dir: (path) => node_fs.existsSync(path) && node_fs.statSync(path).isDirectory(),
	realpath: (path) => node_result(path, () => node_fs.realpathSync(path)),
};

/** In-memory filesystem (test injection): records every mutation it sees. */
export const memory_fs = (
	seed: Record<string, string> = {},
	links: Partial<Record<string, string>> = {},
): FsLike & {
	files: Map<string, string>;
	renamed: Array<{ from: string; to: string }>;
	removed: string[];
} => {
	const files = new Map<string, string>(Object.entries(seed));
	const renamed: Array<{ from: string; to: string }> = [];
	const removed: string[] = [];
	return {
		files,
		renamed,
		removed,
		read_text: (path) => {
			const value = files.get(path);
			return value === undefined ? err({ kind: "not_found", message: `${path} not found` }) : ok(value);
		},
		write_text: (path, text) => {
			files.set(path, text);
			return ok(undefined);
		},
		rename: (from, to) => {
			const value = files.get(from);
			if (value === undefined) return err({ kind: "not_found", message: `${from} not found` });
			files.delete(from);
			files.set(to, value);
			renamed.push({ from, to });
			return ok(undefined);
		},
		mkdir_p: () => ok(undefined),
		remove: (path) => {
			files.delete(path);
			removed.push(path);
			return ok(undefined);
		},
		exists: (path) => files.has(path),
		is_dir: (path) => [...files.keys()].some((key) => key.startsWith(`${path}/`)),
		realpath: (path) => {
			const real = links[path] ?? (files.has(path) ? path : undefined);
			return real === undefined ? err({ kind: "not_found", message: `${path} not found` }) : ok(real);
		},
	};
};

/* ─── process runner ──────────────────────────────────────────────── */

export type RunnerResult = { exitCode: number; stdout: string; stderr: string };

/** Non-throwing by contract: a spawn failure is an exitCode-127 result. */
export type Runner = (cmd: string[]) => RunnerResult;

export const real_runner: Runner = (cmd) => {
	const spawned = try_catch(
		() => Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" }),
		(error: unknown) => error,
	);
	if (!spawned.ok) return { exitCode: 127, stdout: "", stderr: format_error(spawned.error) };
	return {
		exitCode: spawned.value.exitCode,
		stdout: spawned.value.stdout.toString(),
		stderr: spawned.value.stderr.toString(),
	};
};

/** Starts a process in its own session and does not wait, so it outlives a closing tmux popup. */
export const real_launcher: Runner = (cmd) => {
	const [file, ...args] = cmd;
	const spawned = try_catch(
		() => {
			const child = spawn(file, args, { detached: true, stdio: "ignore" });
			child.once("error", (error) => {
				log_diag(`${file}: ${format_error(error)}`);
			});
			child.unref();
			return child.pid;
		},
		(error: unknown) => format_error(error),
	);
	if (!spawned.ok) return { exitCode: 127, stdout: "", stderr: spawned.error };
	if (spawned.value === undefined) return { exitCode: 127, stdout: "", stderr: `cannot start ${file}` };
	return { exitCode: 0, stdout: "", stderr: "" };
};
