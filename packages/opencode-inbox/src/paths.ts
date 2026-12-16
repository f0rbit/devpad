/**
 * @module opencode-inbox/paths
 *
 * Where the devpad inbox daemon's local files live — resolved exactly like
 * the CLI's `packages/cli/src/inbox/paths.ts` (XDG respected, no hardcoded
 * owner layout). Mirrored rather than shared: the published plugin bundles
 * `@devpad/schema/inbox` only, and the CLI's module is not a workspace
 * export.
 *
 *   state:   $XDG_STATE_HOME/devpad/inbox.json   (else ~/.local/state/devpad/inbox.json)
 *   config:  $XDG_CONFIG_HOME/devpad/inbox.json  (else ~/.config/devpad/inbox.json)
 */

import { join } from "node:path";

export type DirEnv = { HOME: string; XDG_STATE_HOME?: string; XDG_CONFIG_HOME?: string };

const first_set = (value: string | undefined, fallback: string): string =>
	value !== undefined && value.trim() !== "" ? value.trim() : fallback;

export const state_dir = (env: DirEnv): string =>
	join(first_set(env.XDG_STATE_HOME, join(env.HOME, ".local", "state")), "devpad");

export const inbox_state_path = (env: DirEnv): string => join(state_dir(env), "inbox.json");

export const config_dir = (env: DirEnv): string =>
	join(first_set(env.XDG_CONFIG_HOME, join(env.HOME, ".config")), "devpad");

export const inbox_config_path = (env: DirEnv): string => join(config_dir(env), "inbox.json");

export const env_from_process = (): DirEnv => ({
	HOME: process.env.HOME ?? "",
	XDG_STATE_HOME: process.env.XDG_STATE_HOME,
	XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
});
