/**
 * @module @devpad/cli/inbox/paths
 *
 * devpad-inbox (task 3.2, AD-15) — where the machine-side files live. Every
 * path derives from `DirEnv` (XDG respected) — never from a hardcoded owner
 * layout. Published defaults:
 *
 *   config:  $XDG_CONFIG_HOME/devpad/inbox.json   (else ~/.config/devpad/inbox.json)
 *   state:   $XDG_STATE_HOME/devpad/inbox.json    (else ~/.local/state/devpad/inbox.json)
 *   plists:  ~/Library/LaunchAgents/tools.devpad.inbox.{daemon,digest}.plist
 */

import { join } from "node:path";
import type { DirEnv } from "./runtime.js";

const first_set = (value: string | undefined, fallback: string): string =>
	value !== undefined && value.trim() !== "" ? value.trim() : fallback;

export const config_dir = (env: DirEnv): string =>
	join(first_set(env.XDG_CONFIG_HOME, join(env.HOME, ".config")), "devpad");

export const inbox_config_path = (env: DirEnv): string => join(config_dir(env), "inbox.json");

export const state_dir = (env: DirEnv): string =>
	join(first_set(env.XDG_STATE_HOME, join(env.HOME, ".local", "state")), "devpad");

export const inbox_state_path = (env: DirEnv): string => join(state_dir(env), "inbox.json");

/** launchd only reads `~/Library/LaunchAgents` — not XDG-movable. */
export const launch_agents_dir = (env: DirEnv): string => join(env.HOME, "Library", "LaunchAgents");
