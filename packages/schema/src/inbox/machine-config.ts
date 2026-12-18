/**
 * @module schema/inbox/machine-config
 *
 * devpad-inbox (AD-15/AD-16, task 3.1) — `~/.config/devpad/inbox.json`,
 * written by `devpad inbox install` and validated everywhere it is read.
 * NO path has a default: `repo_roots` is prompted for, because a published
 * tool must never assume a layout it did not ask for (the owner's dotfiles
 * are the only place personal paths live — task 3.4).
 */

import { z } from "zod";
import { github_repo } from "../validation.js";

export const INBOX_CONFIG_VERSION = 1;

// Generic tmux templates — `{session}` and `{path}` are the only supported
// placeholders and are shell-quoted by the CLI before use. `open_command`
// must reference `{path}`; `{session}` stays optional (a plain
// `tmux-sessionizer {path}` is a valid config — task 3.4's template).
export const INBOX_OPEN_COMMAND_DEFAULT = "tmux new-session -A -s {session} -c {path}";
export const INBOX_OPEN_DETACHED_COMMAND_DEFAULT = "tmux new-session -d -s {session} -c {path}";

export const inbox_machine_config = z.object({
	version: z.literal(INBOX_CONFIG_VERSION),
	// Absolute (or ~-prefixed) directories whose immediate children are
	// candidate workspaces. Prompted for — never defaulted.
	repo_roots: z.array(z.string().min(1)).min(1),
	// `owner/name → path` — for repos that live outside every root.
	repo_overrides: z.record(github_repo, z.string().min(1)).default({}),
	open_command: z
		.string()
		.min(1)
		.refine((command) => command.includes("{path}"), "open_command must contain {path}")
		.default(INBOX_OPEN_COMMAND_DEFAULT),
	open_detached_command: z
		.string()
		.min(1)
		.refine((command) => command.includes("{path}"), "open_detached_command must contain {path}")
		.default(INBOX_OPEN_DETACHED_COMMAND_DEFAULT),
	// Stable per-machine identity — the claim subject in AD-16's auto flow
	// (`machine:<machine_id>`). Generated once at install time.
	machine_id: z.string().min(1),
	machine_name: z.string().min(1).optional(),
	// Auto mode is OFF per machine (AD-16): enabled is false until the owner
	// turns it on, and `auto_projects` is the allowlist — an item whose
	// project is not listed is never acted on automatically.
	auto: z
		.object({
			enabled: z.boolean().default(false),
			auto_projects: z.array(z.string().min(1)).default([]),
		})
		.default({ enabled: false, auto_projects: [] }),
	// AD-26 (M5, phase 6) — desktop notifications are coalesced after
	// `per_repo_hourly` per repo per rolling hour. Additive to the config
	// file, so `INBOX_CONFIG_VERSION` is unchanged; absent key reads as the
	// default. Inbox items, `status` and the plugin are unaffected.
	notify: z.object({ per_repo_hourly: z.number().int().min(1).default(5) }).default({ per_repo_hourly: 5 }),
});
export type InboxMachineConfig = z.infer<typeof inbox_machine_config>;
