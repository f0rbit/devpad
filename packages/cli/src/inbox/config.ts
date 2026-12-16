/**
 * @module @devpad/cli/inbox/config
 *
 * devpad-inbox (task 3.2, AD-15) — `~/.config/devpad/inbox.json`, validated
 * by `inbox_machine_config` from `@devpad/schema/inbox` at every boundary.
 * NO path is defaulted: `repo_roots` is prompted for (or passed via flags),
 * because a published tool must never assume a layout it did not ask for.
 */

import { err, format_error, ok, try_catch, type Result } from "@f0rbit/corpus";
import { inbox_machine_config, type InboxMachineConfig } from "@devpad/schema/inbox";
import type { FsLike } from "./runtime.js";
import { expand_home } from "./workspace.js";

export type ConfigError = { kind: "not_found" | "invalid" | "io"; message: string };

const config_error = (kind: ConfigError["kind"], message: string): { kind: ConfigError["kind"]; message: string } => ({
	kind,
	message,
});

export const read_machine_config = (path: string, fs: FsLike): Result<InboxMachineConfig, ConfigError> => {
	const raw = fs.read_text(path);
	if (!raw.ok) {
		return err(
			raw.error.kind === "not_found"
				? config_error("not_found", `${path} not found - run \`devpad inbox install\``)
				: config_error("io", raw.error.message),
		);
	}
	const parsed = try_catch(
		() => {
			const value: unknown = JSON.parse(raw.value);
			return value;
		},
		(error: unknown) => config_error("invalid", `${path} is not JSON: ${format_error(error)}`),
	);
	if (!parsed.ok) return err(parsed.error);
	const checked = inbox_machine_config.safeParse(parsed.value);
	if (!checked.success) {
		const issues = checked.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ");
		return err(config_error("invalid", `${path} does not match inbox_machine_config: ${issues}`));
	}
	return ok(checked.data);
};

export const write_machine_config = (
	path: string,
	config: InboxMachineConfig,
	fs: FsLike,
): Result<void, ConfigError> => {
	const written = fs.write_text(path, `${JSON.stringify(config, null, 2)}\n`);
	return written.ok ? ok(undefined) : err(config_error("io", `cannot write ${path}: ${written.error.message}`));
};

export const delete_machine_config = (path: string, fs: FsLike): Result<void, ConfigError> => {
	const removed = fs.remove(path);
	return removed.ok ? ok(undefined) : err(config_error("io", removed.error.message));
};

export type InstallAnswers = {
	repo_roots: string[];
	repo_overrides: Record<string, string>;
	open_command?: string;
	open_detached_command?: string;
	machine_id: string;
	machine_name?: string;
};

/**
 * Validate install answers into a machine config. Roots and overrides are
 * home-expanded; the schema's own defaults supply the generic tmux
 * templates when the caller omitted them. Overrides are normalised to
 * `owner/name → path`.
 */
export const build_machine_config = (answers: InstallAnswers, home: string): Result<InboxMachineConfig, string> => {
	const roots = answers.repo_roots.map((root) => expand_home(root.trim(), home)).filter((root) => root !== "");
	if (roots.length === 0)
		return err("at least one repo root is required (a directory whose immediate children are workspaces)");

	const overrides: Record<string, string> = {};
	for (const [repo, path] of Object.entries(answers.repo_overrides)) {
		const trimmed_path = path.trim();
		if (trimmed_path === "") return err(`override for ${repo} has an empty path`);
		overrides[repo] = expand_home(trimmed_path, home);
	}

	const candidate = {
		version: 1 as const,
		repo_roots: roots,
		repo_overrides: overrides,
		...(answers.open_command !== undefined ? { open_command: answers.open_command } : {}),
		...(answers.open_detached_command !== undefined ? { open_detached_command: answers.open_detached_command } : {}),
		machine_id: answers.machine_id,
		...(answers.machine_name !== undefined ? { machine_name: answers.machine_name } : {}),
	};
	const checked = inbox_machine_config.safeParse(candidate);
	if (!checked.success) {
		const issues = checked.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ");
		return err(`invalid machine config: ${issues}`);
	}
	return ok(checked.data);
};
