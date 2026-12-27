/**
 * Server part of the devpad inbox plugin (AD-17), exported as `@devpad/cli`.
 * Registers `/upstream` via `ctx.command.transform`; its executor expands
 * the command into a prompt that walks the agent through filing an
 * upstream issue with the devpad mirror. Nothing else happens here —
 * delivery of unblocked items belongs to the `./tui` part.
 */

import type { Plugin } from "@opencode/plugin";
import { parse_upstream_args, upstream_prompt } from "./upstream";

const plugin: Plugin.Plugin = {
	id: "devpad.inbox",
	async setup(ctx) {
		await ctx.command.transform((editor) => {
			editor.add({
				name: "upstream",
				description: "File an upstream issue in a dependency repo (devpad mirror)",
				execute: async ({ sessionID, prompt, delivery }) => {
					const args = parse_upstream_args(prompt.text);
					await ctx.session.prompt({ sessionID, text: upstream_prompt(args), delivery });
				},
			});
		});
	},
};

export default plugin;
