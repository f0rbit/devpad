/**
 * @module @devpad/cli/inbox/commands
 *
 * devpad-inbox (task 3.2, AD-15) — the `devpad inbox` group: install,
 * daemon, status, list, accept, dismiss, digest. The published glue
 * (`devpad inbox tmux|pick`, task 3.3) registers itself through
 * `register_inbox_glue_commands` with the machine-side deps built here.
 *
 * `status --json` is a published contract (sketchybar + the opencode plugin
 * consume it) — stable snake_case keys, always present. The sketchybar
 * widget (examples/sketchybar/devpad-inbox.lua) reads the top-level block:
 *
 *   {
 *     "total": n, "needs_you": n, "by_project": { "slug": n },
 *     "items": [{ "key": s, "kind": s, "title": s|null, "repo": "owner/name"|null, "number": n? }],
 *     "version": 1,
 *     "machine": { "id": "...", "name": "..." } | null,
 *     "config_path": "...", "state_path": "...",
 *     "counts": { "total": n, "needs_you": n, "by_repo": {..}, "by_workspace": {..} },
 *     "cursor": n|null,
 *     "last_poll": iso|null,
 *     "last_error": str|null,
 *     "services": {
 *       "daemon": { "installed": b, "loaded": b, "plist_path": s },
 *       "digest": { "installed": b, "loaded": b, "plist_path": s }
 *     }
 *   }
 */

import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import { err, ok, type Result } from "@f0rbit/corpus";
import type { ApiClient } from "@devpad/api";
import {
	INBOX_OPEN_COMMAND_DEFAULT,
	INBOX_OPEN_DETACHED_COMMAND_DEFAULT,
	inbox_entries,
	printable,
	type InboxEntry,
	type InboxMachineConfig,
} from "@devpad/schema/inbox";
import type { Command } from "commander";
import type { InboxGlueDeps } from "./deps.js";
import { write_stdout } from "./deps.js";
import {
	build_machine_config,
	delete_machine_config,
	read_machine_config,
	write_machine_config,
	type InstallAnswers,
} from "./config.js";
import {
	run_daemon_loop,
	run_daemon_tick,
	DIGEST_INTERVAL_MS,
	POLL_INTERVAL_MS,
	type DaemonDeps,
	type InboxApi,
} from "./daemon.js";
import { log_diag } from "../printer.js";
import { open_page } from "./open.js";
import { inbox_config_path, inbox_state_path, launch_agents_dir } from "./paths.js";
import { machine_provider, type MachineProvider } from "./provider.js";
import { render_command } from "./quoting.js";
import {
	DAEMON_LABEL,
	DIGEST_LABEL,
	daemon_plist,
	digest_plist,
	launchd_service_manager,
	type LaunchdPlist,
	type ServiceError,
	type ServiceManager,
} from "./service-manager.js";
import { register_inbox_glue_commands } from "./tmux.js";
import {
	env_from_process,
	real_fs,
	real_launcher,
	real_runner,
	type DirEnv,
	type FsLike,
	type Runner,
} from "./runtime.js";
import { compute_counts, item_repo, read_state, remove_item, write_state_atomic } from "./state.js";
import { resolve_workspace } from "./workspace.js";

type ServiceLabel = typeof DAEMON_LABEL | typeof DIGEST_LABEL;

export const plist_path_for = (label: ServiceLabel, env: DirEnv): string =>
	join(launch_agents_dir(env), `${label}.plist`);

/**
 * Earlier releases wrote `daemon.plist` / `digest.plist`. Those names are
 * generic, so the file is only ours when it declares our Label.
 */
const owned_legacy_plist = (label: string, env: DirEnv, fs: FsLike): string | null => {
	const path = join(launch_agents_dir(env), `${label.replace("tools.devpad.inbox.", "")}.plist`);
	const text = fs.read_text(path);
	if (!text.ok) return null;
	const declared = /<key>Label<\/key>\s*<string>([^<]*)<\/string>/.exec(text.value)?.[1];
	return declared === label ? path : null;
};

/** Unloads and deletes our legacy plist, so the same label is free to load from its new path. */
const retire_legacy = (
	plist: LaunchdPlist,
	deps: { env: DirEnv; fs: FsLike; services: ServiceManager },
): Result<void, ServiceError> => {
	const path = owned_legacy_plist(plist.label, deps.env, deps.fs);
	return path === null ? ok(undefined) : deps.services.uninstall(plist, path);
};

/* ─── shared machine deps (injectable for tests) ──────────────────── */

/** The CLI process running right now — what launchd will be told to execute. */
export type EntryPoint = { exec_path: string; entry_path: string; path?: string; tmux_tmpdir?: string };

export type PromptFn = (message: string) => Promise<string>;

export type InboxDeps = {
	get_client: () => ApiClient;
	/** For callers that must report a missing key themselves instead of exiting (the picker popup). */
	try_client: () => Result<ApiClient, string>;
	env: DirEnv;
	fs: FsLike;
	runner: Runner;
	services: ServiceManager;
	provider: () => MachineProvider;
	prompt: PromptFn;
	machine_id: () => string;
	/** The CLI entrypoint running right now — launchd ProgramArguments. */
	entry: () => EntryPoint;
	/** The configured API base URL; review pages open on its origin. */
	base_url: string;
	platform: string;
	launcher: Runner;
};

export const inbox_deps = (
	get_client: () => ApiClient,
	try_client: () => Result<ApiClient, string>,
	base_url: string,
): InboxDeps => ({
	get_client,
	try_client,
	base_url,
	platform: process.platform,
	launcher: real_launcher,
	env: env_from_process(),
	fs: real_fs,
	runner: real_runner,
	services: launchd_service_manager(real_runner, real_fs),
	provider: () => machine_provider(real_runner, real_fs),
	prompt: async (message) => {
		const answer = prompt(message);
		return answer === null ? "" : answer;
	},
	machine_id: () => randomUUID(),
	entry: () => ({
		exec_path: process.execPath,
		entry_path: process.argv[1] ?? "devpad",
		path: process.env.PATH,
		tmux_tmpdir: process.env.TMUX_TMPDIR,
	}),
});

/* ─── machine-side actions (shared with the glue) ─────────────────── */

type OpenDeps = {
	config: InboxMachineConfig;
	env: DirEnv;
	runner: Runner;
	is_dir: (path: string) => boolean;
	base_url: string;
	platform: string;
	launcher: Runner;
};

const open_item = (item: InboxEntry, deps: OpenDeps): Result<void, string> => {
	if (item.kind === "review") return open_page(item.path, deps);
	const repo = item.kind === "unmapped_repo" ? item.repo : (item.project?.repo ?? null);
	if (repo === null) return err(`item ${item.key} has no repo to resolve a workspace from`);
	const resolved = resolve_workspace(repo, deps.config, deps.env, deps.is_dir);
	if (resolved === null) {
		return err(
			`no workspace for ${repo} - add it under a repo root or a --override, then re-run \`devpad inbox install\``,
		);
	}
	const command = render_command(deps.config.open_command, { session: resolved.session, path: resolved.workspace });
	const executed = deps.runner(["/bin/sh", "-c", command]);
	if (executed.exitCode !== 0)
		return err(`open failed (${String(executed.exitCode)}): ${executed.stderr.trim() || command}`);
	return ok(undefined);
};

export const open_key = (key: string, deps: OpenDeps & { fs: FsLike }): Result<void, string> => {
	const state = read_state(inbox_state_path(deps.env), deps.fs);
	const item = inbox_entries(state).find((candidate) => candidate.key === key);
	if (item === undefined) return err(`no inbox item ${key} in the state file - run \`devpad inbox list\``);
	return open_item(item, deps);
};

export const dismiss_key = async (
	key: string,
	deps: { api: InboxApi; env: DirEnv; fs: FsLike; config: InboxMachineConfig; is_dir: (path: string) => boolean },
): Promise<Result<void, string>> => {
	const dismissed = await deps.api.dismiss(key);
	if (!dismissed.ok) return err(dismissed.error.message);
	const state_path = inbox_state_path(deps.env);
	const state = read_state(state_path, deps.fs);
	const written = write_state_atomic(
		state_path,
		remove_item(state, key, { config: deps.config, env: deps.env, is_dir: deps.is_dir }),
		deps.fs,
	);
	if (!written.ok) return err(written.error);
	return ok(undefined);
};

/* ─── status (published contract) ─────────────────────────────────── */

/** One `items` entry — the sketchybar widget's popup row (repo#number). */
export type InboxStatusItem = {
	key: string;
	kind: InboxEntry["kind"];
	title: string | null;
	repo: string | null;
	number?: number;
};

export type InboxStatus = {
	version: number;
	total: number;
	needs_you: number;
	by_project: Record<string, number>;
	items: InboxStatusItem[];
	machine: { id: string; name?: string } | null;
	config_path: string;
	state_path: string;
	counts: { total: number; needs_you: number; by_repo: Record<string, number>; by_workspace: Record<string, number> };
	cursor: number | null;
	last_poll: string | null;
	last_error: string | null;
	/** Auto mode (task 4.3) — null when the machine config is missing/invalid. */
	auto: {
		enabled: boolean;
		projects: string[];
		in_flight: { key: string; task_id: string; claimed_at: string } | null;
		recent: Array<{ ts: string; key: string; decision: string; reason: string }>;
	} | null;
	services: {
		daemon: { installed: boolean; loaded: boolean; plist_path: string };
		digest: { installed: boolean; loaded: boolean; plist_path: string };
	};
};

const by_project_of = (items: readonly InboxEntry[]): Record<string, number> => {
	const by_project: Record<string, number> = {};
	for (const item of items) {
		const slug = item.project?.slug;
		if (slug === undefined) continue;
		by_project[slug] = (by_project[slug] ?? 0) + 1;
	}
	return by_project;
};

const title_of = (item: InboxEntry): string | null => {
	const title = item.kind === "review" ? item.title : item.task?.title;
	return title === undefined ? null : printable(title);
};

const status_item_of = (item: InboxEntry): InboxStatusItem => ({
	key: item.key,
	kind: item.kind,
	title: title_of(item),
	repo: item_repo(item),
	...(item.kind === "issue_opened" || item.kind === "issue_reopened" || item.kind === "shipped"
		? { number: item.issue.number }
		: {}),
});

export const build_status = (deps: { env: DirEnv; fs: FsLike; services: ServiceManager }): InboxStatus => {
	const config_path = inbox_config_path(deps.env);
	const state_path = inbox_state_path(deps.env);
	const config = read_machine_config(config_path, deps.fs);
	const state = read_state(state_path, deps.fs);
	const entries = inbox_entries(state);
	const counts =
		config.ok && entries.length > 0
			? compute_counts(entries, { config: config.value, env: deps.env, is_dir: deps.fs.is_dir })
			: state.counts;
	const service_status = (label: ServiceLabel): InboxStatus["services"]["daemon"] => {
		const path = plist_path_for(label, deps.env);
		const current = deps.services.is_installed(path);
		const legacy = current ? null : owned_legacy_plist(label, deps.env, deps.fs);
		return {
			installed: current || legacy !== null,
			loaded: deps.services.is_loaded(label),
			plist_path: legacy ?? path,
		};
	};
	return {
		version: 1,
		total: counts.total,
		needs_you: counts.needs_you,
		by_project: by_project_of(entries),
		items: entries.map(status_item_of),
		machine: config.ok
			? {
					id: config.value.machine_id,
					...(config.value.machine_name !== undefined ? { name: config.value.machine_name } : {}),
				}
			: null,
		config_path,
		state_path,
		counts,
		cursor: state.cursor,
		last_poll: state.last_poll,
		last_error: state.last_error,
		auto: config.ok
			? {
					enabled: config.value.auto.enabled,
					projects: config.value.auto.auto_projects,
					in_flight: state.auto.in_flight,
					recent: state.auto.recent,
				}
			: null,
		services: {
			daemon: service_status(DAEMON_LABEL),
			digest: service_status(DIGEST_LABEL),
		},
	};
};

/* ─── install ─────────────────────────────────────────────────────── */

export const parse_override = (spec: string): Result<{ repo: string; path: string }, string> => {
	const eq = spec.indexOf("=");
	const repo = eq === -1 ? "" : spec.slice(0, eq).trim();
	const path = eq === -1 ? "" : spec.slice(eq + 1).trim();
	if (repo === "" || path === "") return err(`--override must be owner/name=path, got "${spec}"`);
	return ok({ repo, path });
};

const prompt_roots = async (prompt_fn: PromptFn): Promise<string[]> => {
	const roots: string[] = [];
	for (;;) {
		const line = await prompt_fn(
			roots.length === 0
				? "directory whose immediate children are your workspaces (comma-separated for several): "
				: "another repo root (empty to finish): ",
		);
		const parts = line
			.split(",")
			.map((part) => part.trim())
			.filter((part) => part !== "");
		if (parts.length === 0 && roots.length > 0) return roots;
		if (parts.length === 0) {
			log_diag("install: at least one repo root is required");
			continue;
		}
		roots.push(...parts);
	}
};

const prompt_overrides = async (prompt_fn: PromptFn): Promise<Record<string, string>> => {
	const overrides: Record<string, string> = {};
	for (;;) {
		const line = await prompt_fn("repo override owner/name=path (empty to finish): ");
		if (line.trim() === "") return overrides;
		const parsed = parse_override(line);
		if (!parsed.ok) {
			log_diag(`install: ${parsed.error}`);
			continue;
		}
		overrides[parsed.value.repo] = parsed.value.path;
	}
};

const prompt_with_default = async (prompt_fn: PromptFn, message: string, fallback: string): Promise<string> => {
	const line = await prompt_fn(`${message} [${fallback}]: `);
	return line.trim() === "" ? fallback : line.trim();
};

const FALLBACK_PATH = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];

/** Throwaway locations (bunx / npx caches, temp dirs) vanish — launchd would then point at nothing. */
const UNSTABLE_ENTRY = /\/(\.bun\/install\/cache|_npx|\.npm\/_npx|tmp|var\/folders)\//;

export const is_stable_entry = (entry_path: string): boolean => !UNSTABLE_ENTRY.test(entry_path);

/** Per-shell or temporary directories on PATH: they resolve today and are gone later. */
const EPHEMERAL_BIN = /\/(fnm_multishells|tmp|var\/folders)\//;

/**
 * `process.execPath` is version-pinned under mise/Homebrew, so a runtime
 * upgrade deletes it. Prefer a PATH entry that is a symlinked route to the
 * same binary (`.../bun/latest/bin/bun`, `/opt/homebrew/bin/bun`).
 */
export const stable_exec_path = (exec_path: string, search_path: string | undefined, fs: FsLike): string => {
	const target = fs.realpath(exec_path);
	if (!target.ok) return exec_path;
	const stable = (search_path ?? "")
		.split(":")
		.filter((dir) => dir.startsWith("/"))
		.map((dir) => join(dir, basename(exec_path)))
		.find((candidate) => {
			if (EPHEMERAL_BIN.test(candidate)) return false;
			const real = fs.realpath(candidate);
			return real.ok && real.value === target.value && candidate !== real.value;
		});
	return stable ?? exec_path;
};

const launchd_path = (captured: string | undefined): string =>
	[...new Set([...(captured ?? "").split(":"), ...FALLBACK_PATH].filter((part) => part !== ""))].join(":");

export const install_services = (deps: {
	env: DirEnv;
	fs: FsLike;
	services: ServiceManager;
	entry: () => EntryPoint;
}): Result<{ daemon: string; digest: string }, string> => {
	const entry = deps.entry();
	if (!is_stable_entry(entry.entry_path)) {
		return err(
			`${entry.entry_path} is a temporary install (bunx/npx cache) that launchd cannot rely on - install the CLI globally (\`bun add -g @devpad/cli\`) and run \`devpad inbox install\` from that`,
		);
	}
	// tmux finds its server socket under TMUX_TMPDIR; without it the daemon talks to another server.
	const environment = {
		PATH: launchd_path(entry.path),
		...(entry.tmux_tmpdir ? { TMUX_TMPDIR: entry.tmux_tmpdir } : {}),
	};
	const exec_path = stable_exec_path(entry.exec_path, entry.path, deps.fs);
	const arguments_of = (verb: string[]): string[] => [exec_path, entry.entry_path, ...verb];
	const daemon_path = plist_path_for(DAEMON_LABEL, deps.env);
	const digest_path = plist_path_for(DIGEST_LABEL, deps.env);
	const next_daemon = { ...daemon_plist(arguments_of(["inbox", "daemon"])), environment };
	const retired_daemon = retire_legacy(next_daemon, deps);
	if (!retired_daemon.ok) return err(`legacy daemon plist removal failed: ${retired_daemon.error.message}`);
	const daemon = deps.services.install(next_daemon, daemon_path);
	if (!daemon.ok) return err(`daemon service install failed: ${daemon.error.message}`);
	const next_digest = { ...digest_plist(arguments_of(["inbox", "digest", "--notify"])), environment };
	const retired_digest = retire_legacy(next_digest, deps);
	if (!retired_digest.ok) return err(`legacy digest plist removal failed: ${retired_digest.error.message}`);
	const digest = deps.services.install(next_digest, digest_path);
	if (!digest.ok) return err(`digest service install failed: ${digest.error.message}`);
	return ok({ daemon: daemon_path, digest: digest_path });
};

export const uninstall_services = (deps: {
	env: DirEnv;
	fs: FsLike;
	services: ServiceManager;
}): Result<void, string> => {
	const daemon_path = plist_path_for(DAEMON_LABEL, deps.env);
	const digest_path = plist_path_for(DIGEST_LABEL, deps.env);
	const daemon = deps.services.uninstall(daemon_plist([]), daemon_path);
	if (!daemon.ok) return err(`daemon service uninstall failed: ${daemon.error.message}`);
	const digest = deps.services.uninstall(digest_plist([]), digest_path);
	if (!digest.ok) return err(`digest service uninstall failed: ${digest.error.message}`);
	const legacy_daemon = retire_legacy(daemon_plist([]), deps);
	if (!legacy_daemon.ok) return err(`legacy daemon plist removal failed: ${legacy_daemon.error.message}`);
	const legacy_digest = retire_legacy(digest_plist([]), deps);
	if (!legacy_digest.ok) return err(`legacy digest plist removal failed: ${legacy_digest.error.message}`);
	return ok(undefined);
};

const run_install = async (
	flags: {
		nonInteractive?: boolean;
		repoRoot?: string[];
		override?: string[];
		openCommand?: string;
		openDetachedCommand?: string;
		machineName?: string;
		uninstall?: boolean;
	},
	deps: InboxDeps,
): Promise<number> => {
	const config_path = inbox_config_path(deps.env);
	const state_path = inbox_state_path(deps.env);

	if (flags.uninstall === true) {
		const reversed = uninstall_services(deps);
		if (!reversed.ok) {
			log_diag(`inbox: ${reversed.error}`);
			return 1;
		}
		const removed_config = delete_machine_config(config_path, deps.fs);
		if (!removed_config.ok) log_diag(`inbox: could not remove ${config_path}: ${removed_config.error.message}`);
		const removed_state = deps.fs.remove(state_path);
		if (!removed_state.ok) log_diag(`inbox: could not remove ${state_path}: ${removed_state.error.message}`);
		write_stdout(`uninstalled - ${config_path}, ${state_path} and both launchd plists were removed`);
		return 0;
	}

	const override_specs = flags.override ?? [];
	const flag_overrides: Record<string, string> = {};
	for (const spec of override_specs) {
		const parsed = parse_override(spec);
		if (!parsed.ok) {
			log_diag(`inbox: ${parsed.error}`);
			return 1;
		}
		flag_overrides[parsed.value.repo] = parsed.value.path;
	}

	let answers: InstallAnswers;
	if (flags.nonInteractive === true) {
		answers = {
			repo_roots: flags.repoRoot ?? [],
			repo_overrides: flag_overrides,
			...(flags.openCommand !== undefined ? { open_command: flags.openCommand } : {}),
			...(flags.openDetachedCommand !== undefined ? { open_detached_command: flags.openDetachedCommand } : {}),
			machine_id: deps.machine_id(),
			...(flags.machineName !== undefined ? { machine_name: flags.machineName } : {}),
		};
	} else {
		write_stdout("devpad inbox install - configure how this machine opens workspaces");
		const roots = (flags.repoRoot ?? []).length > 0 ? (flags.repoRoot ?? []) : await prompt_roots(deps.prompt);
		const overrides = Object.keys(flag_overrides).length > 0 ? flag_overrides : await prompt_overrides(deps.prompt);
		answers = {
			repo_roots: roots,
			repo_overrides: overrides,
			open_command: await prompt_with_default(
				deps.prompt,
				"open command",
				flags.openCommand ?? INBOX_OPEN_COMMAND_DEFAULT,
			),
			open_detached_command: await prompt_with_default(
				deps.prompt,
				"open-detached command",
				flags.openDetachedCommand ?? INBOX_OPEN_DETACHED_COMMAND_DEFAULT,
			),
			machine_id: deps.machine_id(),
			...(flags.machineName !== undefined ? { machine_name: flags.machineName } : {}),
		};
	}

	const config = build_machine_config(answers, deps.env.HOME);
	if (!config.ok) {
		log_diag(`inbox: ${config.error}`);
		return 1;
	}

	const dir = config_path.slice(0, Math.max(config_path.lastIndexOf("/"), 0));
	const made = deps.fs.mkdir_p(dir);
	if (!made.ok) {
		log_diag(`inbox: cannot create ${dir}: ${made.error.message}`);
		return 1;
	}
	const saved = write_machine_config(config_path, config.value, deps.fs);
	if (!saved.ok) {
		log_diag(`inbox: ${saved.error.message}`);
		return 1;
	}

	const services = install_services(deps);
	if (!services.ok) {
		log_diag(`inbox: ${services.error}`);
		return 1;
	}

	write_stdout(`config written to ${config_path}`);
	write_stdout(`repo roots: ${config.value.repo_roots.join(", ")}`);
	write_stdout(
		`daemon loaded (${services.value.daemon}) - polls every ${String(Math.round(POLL_INTERVAL_MS / 1000))}s`,
	);
	write_stdout(`digest loaded (${services.value.digest}) - weekdays 09:00`);
	write_stdout("next: `devpad inbox tmux --install` for the status segment + picker");
	return 0;
};

const task_line = (entry: { task: { title: string }; project: { slug: string } | null }): string =>
	`  ${printable(entry.task.title)} | ${entry.project?.slug ?? "-"}`;

/* ─── command registration ────────────────────────────────────────── */

export function register_inbox_commands(inbox_cmd: Command, deps: InboxDeps): void {
	const config_of = (): Result<InboxMachineConfig, string> => {
		const read = read_machine_config(inbox_config_path(deps.env), deps.fs);
		return read.ok ? ok(read.value) : err(read.error.message);
	};

	const machine = (api: InboxApi, config: InboxMachineConfig, provider: MachineProvider): DaemonDeps => ({
		api,
		config,
		env: deps.env,
		fs: deps.fs,
		state_path: inbox_state_path(deps.env),
		provider,
		digest_interval_ms: DIGEST_INTERVAL_MS,
		interval_ms: POLL_INTERVAL_MS,
		auto: {
			tasks: deps.get_client().tasks,
			config,
			env: deps.env,
			is_dir: deps.fs.is_dir,
			runner: deps.runner,
			now_ms: () => provider.now_ms(),
		},
	});

	const open_deps = (config: InboxMachineConfig): OpenDeps & { fs: FsLike } => ({
		config,
		env: deps.env,
		fs: deps.fs,
		runner: deps.runner,
		is_dir: deps.fs.is_dir,
		base_url: deps.base_url,
		platform: deps.platform,
		launcher: deps.launcher,
	});

	// Task 3.3's published glue — tmux snippet + picker — on the same group.
	const glue_deps: InboxGlueDeps = {
		state_file_path: async () => ok(inbox_state_path(deps.env)),
		open: async (item) => {
			const config = config_of();
			if (!config.ok) return err(config.error);
			return open_item(item, open_deps(config.value));
		},
		accept: async (key) => {
			const config = config_of();
			if (!config.ok) return err(config.error);
			return open_key(key, open_deps(config.value));
		},
		dismiss: async (key) => {
			const config = config_of();
			if (!config.ok) return err(config.error);
			const client = deps.try_client();
			if (!client.ok) return err(`${client.error} - run \`devpad login\``);
			return dismiss_key(key, {
				api: client.value.inbox,
				env: deps.env,
				fs: deps.fs,
				config: config.value,
				is_dir: deps.fs.is_dir,
			});
		},
	};
	register_inbox_glue_commands(inbox_cmd, glue_deps);

	inbox_cmd
		.command("install")
		.description("configure this machine (repo roots, open command) and install the launchd services")
		.option("--non-interactive", "fail instead of prompting; every input must be a flag", false)
		.option("--repo-root <dir>", "directory whose immediate children are workspaces (repeatable)", collect, [])
		.option("--override <spec>", "repo override owner/name=path (repeatable)", collect, [])
		.option("--open-command <template>", "workspace open command ({session}/{path} shell-quoted)")
		.option("--open-detached-command <template>", "detached open command ({session}/{path} shell-quoted)")
		.option("--machine-name <name>", "human-readable machine name")
		.option("--uninstall", "remove the config, state file and both launchd services", false)
		.action(async (flags: Parameters<typeof run_install>[0]) => {
			const code = await run_install(flags, deps);
			if (code !== 0) process.exit(code);
		});

	inbox_cmd
		.command("daemon")
		.description("run the inbox poll loop (launchd runs this; --once for a single poll)")
		.option("--once", "run one poll tick and exit", false)
		.action(async (flags: { once?: boolean }) => {
			const config = config_of();
			if (!config.ok) {
				log_diag(`inbox: ${config.error}`);
				process.exit(1);
			}
			const daemon_deps = machine(deps.get_client().inbox, config.value, deps.provider());
			if (flags.once === true) {
				const tick = await run_daemon_tick(daemon_deps, { run_digest: true });
				if (!tick.ok) {
					log_diag(`inbox daemon: ${tick.error.message}`);
					process.exit(1);
				}
				write_stdout(
					`polled: ${String(tick.value.total)} items, ${String(tick.value.notified)} notified, ${String(tick.value.tmux_marked)} tmux sessions marked${tick.value.backfilled > 0 ? `, ${String(tick.value.backfilled)} backfilled from the digest` : ""}`,
				);
				return;
			}
			const stop = { stopped: false };
			const on_signal = (): void => {
				stop.stopped = true;
			};
			process.on("SIGTERM", on_signal);
			process.on("SIGINT", on_signal);
			const outcome = await run_daemon_loop(daemon_deps, stop);
			if (outcome.kind === "stopped" && outcome.reason === "auth") {
				log_diag(
					"inbox daemon: devpad rejected the API key (401) - run `devpad login`, then the daemon restarts on next load",
				);
				process.exit(0);
			}
		});

	inbox_cmd
		.command("status")
		.description("local inbox status (the --json shape is a published contract for sketchybar and the plugin)")
		.option("--json", "machine-readable status", false)
		.action((flags: { json?: boolean }) => {
			const status = build_status(deps);
			if (flags.json === true) {
				write_stdout(JSON.stringify(status, null, 2));
				return;
			}
			write_stdout(`items: ${String(status.counts.total)} (needs you: ${String(status.counts.needs_you)})`);
			write_stdout(
				`last poll: ${status.last_poll ?? "never"}${status.last_error !== null ? ` - last error: ${status.last_error}` : ""}`,
			);
			write_stdout(`machine: ${status.machine === null ? "not installed" : status.machine.id}`);
			if (status.auto !== null) {
				const last = status.auto.recent.at(-1);
				write_stdout(
					`auto: ${status.auto.enabled ? `on (${String(status.auto.projects.length)} projects)` : "off"}${status.auto.in_flight === null ? "" : ` / in flight ${status.auto.in_flight.key}`}${last === undefined ? "" : ` / last: ${last.decision} ${last.reason}`}`,
				);
			}
			write_stdout(
				`daemon: ${status.services.daemon.installed ? (status.services.daemon.loaded ? "loaded" : "installed, not loaded") : "not installed"}`,
			);
			write_stdout(
				`digest: ${status.services.digest.installed ? (status.services.digest.loaded ? "loaded" : "installed, not loaded") : "not installed"}`,
			);
		});

	inbox_cmd
		.command("list")
		.description("list the locally cached inbox items (no network)")
		.option("--json", "print the raw items array", false)
		.action((flags: { json?: boolean }) => {
			const state = read_state(inbox_state_path(deps.env), deps.fs);
			if (flags.json === true) {
				write_stdout(JSON.stringify(state.items, null, 2));
				return;
			}
			const entries = inbox_entries(state);
			if (entries.length === 0) {
				write_stdout("inbox empty (last poll: " + (state.last_poll ?? "never") + ")");
				return;
			}
			for (const item of entries) {
				const repo = item_repo(item) ?? "-";
				write_stdout(`${item.key}\t${item.kind}\t${repo}\t${title_of(item) ?? repo}\t${item.changed_at}`);
			}
		});

	inbox_cmd
		.command("accept <key>")
		.description("open the item's workspace, or a review's web page (no network)")
		.action(async (key: string) => {
			const config = config_of();
			if (!config.ok) {
				log_diag(`inbox: ${config.error}`);
				process.exit(1);
			}
			const opened = open_key(key, open_deps(config.value));
			if (!opened.ok) {
				log_diag(`inbox: ${opened.error}`);
				process.exit(1);
			}
			write_stdout(`opened ${key}`);
		});

	inbox_cmd
		.command("dismiss <key>")
		.description("dismiss the item on the server and drop it from the local state")
		.action(async (key: string) => {
			const config = config_of();
			if (!config.ok) {
				log_diag(`inbox: ${config.error}`);
				process.exit(1);
			}
			const dismissed = await dismiss_key(key, {
				api: deps.get_client().inbox,
				env: deps.env,
				fs: deps.fs,
				config: config.value,
				is_dir: deps.fs.is_dir,
			});
			if (!dismissed.ok) {
				log_diag(`inbox: ${dismissed.error}`);
				process.exit(1);
			}
			write_stdout(`dismissed ${key}`);
		});

	inbox_cmd
		.command("digest")
		.description("print the digest groups (unblocked / needs-you / unreleased / stale / unmapped repos)")
		.option("--notify", "post one summary notification (the launchd digest job runs this)", false)
		.action(async (flags: { notify?: boolean }) => {
			const digest = await deps.get_client().inbox.digest();
			if (!digest.ok) {
				log_diag(`inbox: ${digest.error.message}`);
				process.exit(1);
			}
			const value = digest.value;
			const reviews = value.reviews ?? [];
			write_stdout(`waiting on you (${String(reviews.length)})`);
			for (const item of reviews) write_stdout(`  ${printable(item.title)}`);
			write_stdout(`unblocked (${String(value.unblocked.length)})`);
			for (const item of value.unblocked) write_stdout(task_line(item));
			write_stdout(`needs you (${String(value.needs_you.length)})`);
			for (const item of value.needs_you) write_stdout(task_line(item));
			write_stdout(`unreleased (${String(value.unreleased.length)})`);
			for (const entry of value.unreleased) write_stdout(task_line(entry));
			write_stdout(`stale (${String(value.stale.length)})`);
			for (const entry of value.stale) write_stdout(task_line(entry));
			write_stdout(`unmapped repos (${String(value.unmapped_repos.length)})`);
			for (const item of value.unmapped_repos) write_stdout(`  ${item.repo} (${String(item.open_count)} open)`);
			if (flags.notify === true) {
				const provider = deps.provider();
				provider.notify(
					"devpad digest",
					`${String(value.unblocked.length)} unblocked, ${String(value.needs_you.length + reviews.length)} needs you, ${String(value.unreleased.length)} unreleased, ${String(value.stale.length)} stale`,
				);
			}
		});
}

const collect = (value: string, previous: string[]): string[] => [...previous, value];
