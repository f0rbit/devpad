/**
 * @module @devpad/cli/github-commands
 *
 * devpad-inbox (task 1.5) — `devpad github connect|installations|repos|sync`
 * over the GitHub App management surface (AD-19). `connect` deliberately
 * does NOT call the API: connecting proves a human browser identity, so an
 * API key can't do it — the command prints (and with `--open` opens) the
 * account page where the connect button starts the install flow.
 */

import { type ApiClient, getTool } from "@devpad/api";
import type { Command } from "commander";
import { fail_with, make_spinner } from "./printer.js";

type ClientFactory = () => ApiClient;

async function print_json(data: unknown): Promise<void> {
	const output = JSON.stringify(data, null, 2) + "\n";
	const flushed = process.stdout.write(output);
	if (!flushed) await new Promise<void>((resolve) => process.stdout.once("drain", resolve));
}

async function print_text(text: string): Promise<void> {
	const flushed = process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
	if (!flushed) await new Promise<void>((resolve) => process.stdout.once("drain", resolve));
}

/** The account page on the configured host — `DEVPAD_BASE_URL` strips its `/api/v1` suffix. */
const account_url_for = (): string => {
	const base_url = process.env.DEVPAD_BASE_URL || "https://devpad.tools/api/v1";
	return `${base_url.replace(/\/api\/v1\/?$/, "")}/account`;
};

export function register_github_commands(github: Command, get_client: ClientFactory): void {
	github
		.command("connect")
		.description(
			"Connect a GitHub account. Connect needs a browser session (an API key can't prove a human identity), so this prints — and with --open opens — the devpad account page where the connect button starts the GitHub App install flow.",
		)
		.option("--open", "Open the account page in the default browser (macOS)")
		.action(async (options: { open?: boolean }) => {
			const url = account_url_for();
			await print_text(
				[
					"GitHub connect happens in the browser (it needs your devpad session):",
					`  ${url}`,
					'Click "Connect GitHub" there to start the GitHub App install flow.',
					"",
					"Then check back with: devpad github installations",
				].join("\n"),
			);
			if (options.open) {
				const proc = Bun.spawn(["open", url]);
				await proc.exited;
			}
		});

	github
		.command("installations")
		.description("List your connected GitHub App installations with their repo counts")
		.action(async () => {
			const spinner = make_spinner("Fetching installations...").start();
			const result = await get_client().github.installations.list();
			if (!result.ok) return fail_with(spinner, result.error.message);
			spinner.succeed("Installations fetched");
			await print_json(result.value);
		});

	github
		.command("repos")
		.description(
			"List the repositories of your connected GitHub App installations, each with its linked project (or null) and open-issue count",
		)
		.option("--unmapped", "Only repos not linked to a devpad project")
		.action(async (options: { unmapped?: boolean }) => {
			const spinner = make_spinner("Fetching installation repos...").start();
			const tool = getTool("devpad_github_repos");
			if (!tool) return fail_with(spinner, "Tool not found: devpad_github_repos");
			const result = await tool.execute(get_client(), { unmapped: options.unmapped === true });
			spinner.succeed("Repos fetched");
			await print_json(result);
		});

	github
		.command("sync <repo>")
		.description(
			"Force an immediate issue sync for one repo of your connected installations (<owner/name> or the numeric repo id)",
		)
		.action(async (repo: string) => {
			const spinner = make_spinner("Resolving repo...").start();
			const client = get_client();
			const installations = await client.github.installations.list();
			if (!installations.ok) return fail_with(spinner, installations.error.message);
			const pages = await Promise.all(
				installations.value.map((installation) => client.github.installations.repos(installation.installation_id)),
			);
			const repos = pages.flatMap((page) => (page.ok ? page.value : []));
			const numeric = /^\d+$/.test(repo) ? Number(repo) : null;
			const target = repos.find((row) =>
				numeric !== null ? row.repo_id === numeric : row.repo.toLowerCase() === repo.toLowerCase(),
			);
			if (target === undefined)
				return fail_with(spinner, `repo "${repo}" is not in any of your connected installations`);
			const result = await client.github.sync(target.repo_id);
			if (!result.ok) return fail_with(spinner, result.error.message);
			spinner.succeed(`Synced ${target.repo}`);
			await print_json(result.value);
		});
}
