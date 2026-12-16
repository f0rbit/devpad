/**
 * @module @devpad/cli/inbox/workspace
 *
 * devpad-inbox (task 3.2, AD-15) — resolving an inbox item to a workspace on
 * THIS machine. `repo_roots` are the only source of candidate workspaces
 * (their immediate children); `repo_overrides` map an `owner/name` to a
 * path anywhere on disk. There is NO implicit `~/dev` — a root the user did
 * not configure is never consulted.
 */

import { basename, join } from "node:path";
import type { InboxMachineConfig } from "@devpad/schema/inbox";
import type { DirEnv } from "./runtime.js";

/** `~` and `~/…` → absolute under `HOME`; everything else passes through. */
export const expand_home = (path: string, home: string): string => {
	if (path === "~") return home;
	if (path.startsWith("~/")) return join(home, path.slice(2));
	return path;
};

/**
 * The tmux session name for a workspace: the directory's basename with `.`
 * and `:` replaced by `_` (both are tmux-format separators). Shell-quoting
 * at the template layer handles the rest.
 */
export const session_name_for = (workspace: string): string => basename(workspace).replace(/[.:]/g, "_");

export type WorkspaceResolution = { workspace: string; session: string };

export type WorkspaceConfig = Pick<InboxMachineConfig, "repo_roots" | "repo_overrides">;

export const resolve_workspace = (
	repo: string,
	config: WorkspaceConfig,
	env: DirEnv,
	is_dir: (path: string) => boolean,
): WorkspaceResolution | null => {
	const name = repo.includes("/") ? (repo.split("/")[1] ?? "") : repo;
	if (name === "") return null;

	if (Object.hasOwn(config.repo_overrides, repo)) {
		const workspace = expand_home(config.repo_overrides[repo], env.HOME);
		return { workspace, session: session_name_for(workspace) };
	}

	for (const root of config.repo_roots) {
		const expanded_root = expand_home(root, env.HOME);
		const workspace = join(expanded_root, name);
		if (is_dir(workspace)) return { workspace, session: session_name_for(workspace) };
	}
	return null;
};
