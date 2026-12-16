/**
 * @module @devpad/cli/upstream-commands
 *
 * devpad-inbox (task 2.5, AD-14) — `devpad upstream file`. Files an issue in
 * a target repo through the caller's installed GitHub App, mirrors it into
 * devpad and blocks the consumer with it. Exit codes are part of the
 * contract: 0 filed/attached, 2 duplicates (nothing filed — re-run with
 * `--attach` or `--force-new`), 3 `repo_not_installed` (prints the install
 * URL), 4 `filed_unlinked` (issue exists, mirror/link failed — the retry is
 * idempotent), 1 everything else.
 */

import type { ApiClient, ApiResult } from "@devpad/api";
import { err, ok, try_catch, try_catch_async, type Result } from "@f0rbit/corpus";
import {
	FILE_UPSTREAM_AUTONOMY,
	file_upstream_error_wire,
	type FileUpstreamAutonomy,
	type FileUpstreamDuplicateCandidate,
	type FileUpstreamRequestInput,
	type FileUpstreamResponse,
} from "@devpad/schema/inbox";
import type { Command } from "commander";
import { log_diag, make_spinner } from "./printer.js";

type ClientFactory = () => ApiClient;

export type UpstreamFileFlags = {
	repo?: string;
	title?: string;
	body?: string;
	bodyFile?: string;
	task?: string;
	project?: string;
	fromRepo?: string;
	until?: string;
	needsHuman?: string;
	instructions?: string;
	attach?: string;
	forceNew?: boolean;
	autonomy?: string;
	json?: boolean;
};

/* ─── pure flag → request mapping (unit-tested) ─────────────────── */

export const parse_attach_ref = (ref: string): { repo: string; number: number } | null => {
	const match = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(ref.trim());
	if (match === null) return null;
	return { repo: match[1], number: Number(match[2]) };
};

/** `git@github.com:owner/name.git`, `https://github.com/owner/name.git` (`.git` optional) → `owner/name`. GitHub only — the App files GitHub issues. */
export const repo_from_remote_url = (url: string): string | null => {
	const trimmed = url.trim();
	const ssh = /^git@github\.com:([^/]+)\/(.+?)(?:\.git)?$/.exec(trimmed);
	const https = /^https:\/\/github\.com\/([^/]+)\/(.+?)(?:\.git)?$/.exec(trimmed);
	const match = ssh ?? https;
	return match === null ? null : `${match[1]}/${match[2]}`;
};

export const build_consumer = (
	flags: UpstreamFileFlags,
	inferred_repo: string | null,
): Result<FileUpstreamRequestInput["consumer"], string> => {
	if (flags.task !== undefined) {
		if (flags.project !== undefined || flags.fromRepo !== undefined)
			return err("use only one of --task, --project or --from-repo");
		return ok({ task_id: flags.task });
	}
	if (flags.project !== undefined) {
		if (flags.fromRepo !== undefined) return err("use only one of --task, --project or --from-repo");
		return ok({ project_id: flags.project });
	}
	if (flags.fromRepo !== undefined) return ok({ repo: flags.fromRepo });
	if (inferred_repo !== null) return ok({ repo: inferred_repo });
	return err("specify what this upstream work blocks: --task <id>, --project <id> or --from-repo <owner/name>");
};

export const build_upstream_request = (
	flags: UpstreamFileFlags,
	body: string,
	inferred_repo: string | null,
): Result<FileUpstreamRequestInput, string> => {
	if (flags.repo === undefined || flags.repo === "") return err("--repo <owner/name> is required (the target repo)");
	const title = flags.title;
	if (title === undefined || title === "") return err("--title is required");

	const complete_on: FileUpstreamRequestInput["complete_on"] =
		flags.until === "released" ? "released" : flags.until === "closed" ? "closed" : undefined;
	if (flags.until !== undefined && complete_on === undefined)
		return err(`--until must be closed or released, got "${flags.until}"`);

	const autonomy: FileUpstreamAutonomy | undefined = FILE_UPSTREAM_AUTONOMY.find((value) => value === flags.autonomy);
	if (flags.autonomy !== undefined && autonomy === undefined)
		return err(`--autonomy must be one of ${FILE_UPSTREAM_AUTONOMY.join("|")}, got "${flags.autonomy}"`);

	if (flags.needsHuman === undefined && flags.instructions !== undefined)
		return err("--instructions needs --needs-human <title>");
	const needs_human =
		flags.needsHuman === undefined ? undefined : { title: flags.needsHuman, instructions: flags.instructions ?? "" };

	let attach_to: { repo: string; number: number } | undefined;
	if (flags.attach !== undefined) {
		const parsed = parse_attach_ref(flags.attach);
		if (parsed === null) return err(`--attach must be owner/name#N, got "${flags.attach}"`);
		if (flags.forceNew === true) return err("--attach and --force-new are contradictory");
		attach_to = parsed;
	}

	const consumer = build_consumer(flags, inferred_repo);
	if (!consumer.ok) return consumer;

	return ok({
		target_repo: flags.repo,
		title,
		body,
		consumer: consumer.value,
		...(complete_on !== undefined ? { complete_on } : {}),
		...(autonomy !== undefined ? { autonomy } : {}),
		...(needs_human !== undefined ? { needs_human } : {}),
		...(attach_to !== undefined ? { attach_to } : {}),
		...(flags.forceNew === true ? { force_new: true } : {}),
	});
};

/* ─── response → outcome → exit code (unit-tested) ──────────────── */

export type UpstreamOutcome =
	| { kind: "ok"; response: FileUpstreamResponse }
	| { kind: "duplicates"; candidates: FileUpstreamDuplicateCandidate[] }
	| { kind: "not_installed"; repo: string; install_url: string }
	| { kind: "error"; message: string };

export const classify_upstream_result = (result: ApiResult<FileUpstreamResponse>): UpstreamOutcome => {
	if (!result.ok) {
		const wire = file_upstream_error_wire.safeParse(result.error.details);
		if (wire.success) return { kind: "not_installed", repo: wire.data.repo, install_url: wire.data.install_url };
		return { kind: "error", message: result.error.message };
	}
	return result.value.kind === "duplicates"
		? { kind: "duplicates", candidates: result.value.candidates }
		: { kind: "ok", response: result.value };
};

export const upstream_exit_code = (outcome: UpstreamOutcome): number => {
	if (outcome.kind === "ok") return outcome.response.kind === "filed_unlinked" ? 4 : 0;
	if (outcome.kind === "duplicates") return 2;
	if (outcome.kind === "not_installed") return 3;
	return 1;
};

/* ─── output ─────────────────────────────────────────────────────── */

const write_stdout = async (text: string): Promise<void> => {
	const flushed = process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
	if (!flushed) await new Promise<void>((resolve) => process.stdout.once("drain", resolve));
};

const warning_lines = (warnings: readonly string[]): string[] =>
	warnings.map(
		(warning) =>
			`warning: ${warning}${
				warning === "no_releases_seen"
					? " — no GitHub release seen for this repo since mirroring began; complete_on 'released' may never complete"
					: ""
			}`,
	);

export const outcome_lines = (outcome: UpstreamOutcome): string[] => {
	switch (outcome.kind) {
		case "ok": {
			const response = outcome.response;
			// Unreachable through `classify` (duplicates never lands in "ok"),
			// but the response union still carries the variant.
			if (response.kind === "duplicates") return [];
			const header =
				response.kind === "filed"
					? `filed ${response.issue.repo}#${String(response.issue.number)}`
					: response.kind === "attached"
						? `attached ${response.issue.repo}#${String(response.issue.number)}`
						: `filed ${response.issue.repo}#${String(response.issue.number)} (unlinked)`;
			const lines = [header, `  issue: ${response.issue_url}`];
			if (response.task !== null) lines.push(`  mirror task: ${response.task.id}`);
			if (response.consumer_task !== null) lines.push(`  blocked task: ${response.consumer_task.id}`);
			lines.push(...warning_lines(response.warnings));
			if (response.kind === "filed_unlinked") {
				lines.push(
					"  the issue exists but the devpad mirror/link step did not finish — re-run the same command; the retry is idempotent",
				);
			}
			return lines;
		}
		case "duplicates": {
			const lines = ["duplicate upstream work found — nothing was filed:"];
			for (const candidate of outcome.candidates) {
				lines.push(
					`  ${candidate.issue.repo}#${String(candidate.issue.number)}  ${candidate.title}  (task ${candidate.task_id}, score ${candidate.score.toFixed(2)})`,
				);
			}
			lines.push("re-run with --attach <owner/name#N> to block on a candidate, or --force-new to file anyway");
			return lines;
		}
		case "not_installed":
			return [
				`repo ${outcome.repo} is not in any of your installed GitHub Apps.`,
				`Install the App first: ${outcome.install_url}`,
			];
		case "error":
			return [`error: ${outcome.message}`];
	}
};

const outcome_json = (outcome: UpstreamOutcome): unknown => {
	switch (outcome.kind) {
		case "ok":
			return outcome.response;
		case "duplicates":
			return { kind: "duplicates", candidates: outcome.candidates };
		case "not_installed":
			return { error: "repo_not_installed", repo: outcome.repo, install_url: outcome.install_url };
		case "error":
			return { error: outcome.message };
	}
};

/* ─── environment probes ─────────────────────────────────────────── */

/** Cheap inference: one `git config --get remote.origin.url` probe, no repo walk. */
export const git_origin_url = (): string | null => {
	const probed = try_catch(
		() => Bun.spawnSync(["git", "config", "--get", "remote.origin.url"], { cwd: process.cwd() }),
		(e: unknown) => e,
	);
	if (!probed.ok || probed.value.exitCode !== 0) return null;
	const url = probed.value.stdout.toString().trim();
	return url === "" ? null : url;
};

const body_for = async (flags: UpstreamFileFlags): Promise<Result<string, string>> => {
	if (flags.body !== undefined && flags.bodyFile !== undefined)
		return err("use only one of --body, --body-file or piped stdin");
	if (flags.body !== undefined) return ok(flags.body);
	if (flags.bodyFile !== undefined) {
		const read = await try_catch_async(
			async () => await Bun.file(flags.bodyFile ?? "").text(),
			(e: unknown) => e,
		);
		if (!read.ok) return err(`--body-file ${flags.bodyFile} is unreadable`);
		return ok(read.value);
	}
	if (process.stdin.isTTY) return ok("");
	return ok(await Bun.stdin.text());
};

/* ─── command registration ───────────────────────────────────────── */

export function register_upstream_commands(program: Command, get_client: ClientFactory): void {
	const upstream = program.command("upstream").description("File work upstream through your installed GitHub App");

	upstream
		.command("file")
		.description(
			"File an issue in another repo through your installed GitHub App, mirror it into devpad and block a task with it. Exit 2 on duplicates, 3 when the repo needs the App installed, 4 when the issue filed but linking failed (retry is idempotent).",
		)
		.requiredOption("--repo <owner/name>", "Target repo to file into (must be in your installed GitHub App)")
		.requiredOption("--title <title>", "Issue title")
		.option("--body <text>", "Issue body (markdown)")
		.option("--body-file <path>", "Read the issue body from a file")
		.option("--task <id>", "The devpad task this upstream work blocks")
		.option("--project <id>", "The devpad project this upstream work blocks")
		.option("--from-repo <owner/name>", "The repo whose devpad project this upstream work blocks")
		.option("--until <state>", "When the mirror completes: closed (default) or released (library dependencies)")
		.option("--needs-human <title>", "Also create a human blocker task with this title")
		.option("--instructions <text>", "Instructions for the human blocker (needs --needs-human)")
		.option("--attach <owner/name#N>", "Attach to an existing upstream issue instead of filing")
		.option("--force-new", "File even when duplicates are found")
		.option("--autonomy <mode>", "Upstream autonomy: notify (default) | queue | auto")
		.option("--json", "Print the response as JSON (only JSON on stdout)")
		.action(async (flags: UpstreamFileFlags) => {
			const body = await body_for(flags);
			if (!body.ok) {
				log_diag(`error: ${body.error}`);
				process.exit(1);
			}

			const inferred =
				flags.task === undefined && flags.project === undefined && flags.fromRepo === undefined
					? repo_from_remote_url(git_origin_url() ?? "")
					: null;
			const request = build_upstream_request(flags, body.value, inferred);
			if (!request.ok) {
				log_diag(`error: ${request.error}`);
				process.exit(1);
			}

			const spinner = make_spinner("Filing upstream...").start();
			const result = await get_client().issues.fileUpstream(request.value);
			const outcome = classify_upstream_result(result);
			const exit_code = upstream_exit_code(outcome);
			spinner.stop();

			if (flags.json === true) await write_stdout(JSON.stringify(outcome_json(outcome), null, 2));
			else await write_stdout(outcome_lines(outcome).join("\n"));

			if (exit_code !== 0) process.exit(exit_code);
		});
}
