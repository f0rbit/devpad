import { getBrowserClient } from "@devpad/core/ui/client";
import type { GithubRepoSyncRow } from "@devpad/schema/github";
import { Banner, Button, Select, Toaster, toast } from "@f0rbit/ui";
import Clock from "lucide-solid/icons/clock";
import RefreshCw from "lucide-solid/icons/refresh-cw";
import { createSignal, For, Show } from "solid-js";
import { run_task } from "@/lib/run-task";
import { repo_of_url } from "@/utils/github-repo";
import { formatRelativeTime } from "@/utils/time-utils";

export type RepoPickerInstallation = {
	installation_id: number;
	account_login: string;
	account_type: "User" | "Organization";
	manage_url: string;
};

export type RepoPickerRepo = GithubRepoSyncRow & {
	installation_id: number;
	installation_login: string;
};

export type GithubSettingsData = {
	installations: RepoPickerInstallation[];
	repos: RepoPickerRepo[];
	/** project row id → display name, for the "→ <project>" labels. */
	project_names: Record<string, string>;
};

type GithubRepoPickerProps = {
	id?: string;
	data: GithubSettingsData;
	/** The live, saved link — sync state and the not-in-app warning read this, never the unsaved pick. */
	current_repo_url: string | null;
	/** This project's row id; repos linked to another project are disabled. */
	project_id: string | null;
	value: string;
	on_pick: (repo: RepoPickerRepo) => void;
};

export default function GithubRepoPicker(props: GithubRepoPickerProps) {
	const client = getBrowserClient();
	const [syncing, set_syncing] = createSignal(false);

	const current_repo = () => repo_of_url(props.current_repo_url);
	const current_row = () => props.data.repos.find((row) => row.repo === current_repo());

	const missing_repo = () => {
		const repo = current_repo();
		if (!repo) return null;
		const row = current_row();
		return row === undefined || row.removed_at !== null ? repo : null;
	};

	const manage_url = () => {
		const row = current_row();
		const installation =
			props.data.installations.find(
				(candidate) => row !== undefined && candidate.installation_id === row.installation_id,
			) ?? props.data.installations.at(0);
		return installation === undefined ? null : installation.manage_url;
	};

	const pick = (value: string) => {
		const repo = repo_of_url(value);
		const row = props.data.repos.find((candidate) => candidate.repo === repo);
		if (row) props.on_pick(row);
	};

	const sync_now = () => {
		const row = current_row();
		if (!row || syncing()) return;
		set_syncing(true);
		run_task(
			(async () => {
				const result = await client.github.sync(row.repo_id);
				set_syncing(false);
				if (!result.ok) {
					toast({ tone: "error", title: "sync failed", body: result.error.message });
					return;
				}
				const report = result.value;
				toast({
					tone: "success",
					title: "sync finished",
					body: `${String(report.issues_upserted)} issue${report.issues_upserted === 1 ? "" : "s"} upserted · ${String(report.not_modified)} unchanged${report.failures > 0 ? ` · ${String(report.failures)} failed` : ""}.`,
				});
			})(),
			{ component: "github-repo-picker", action: "sync" },
		);
	};

	return (
		<div class="stack stack-sm">
			<Toaster />
			<Select
				id={props.id}
				data-testid="repo-picker"
				value={props.value}
				onChange={(e) => {
					pick(e.currentTarget.value);
				}}
			>
				<Show when={props.value === ""}>
					<option value="" disabled>
						choose a repo…
					</option>
				</Show>
				<Show when={missing_repo()} keyed>
					{(repo) => <option value={`https://github.com/${repo}`}>{`${repo} · not in your github app`}</option>}
				</Show>
				<For each={props.data.installations}>
					{(installation) => {
						const rows = props.data.repos.filter((row) => row.installation_id === installation.installation_id);
						if (rows.length === 0) return null;
						return (
							<optgroup label={installation.account_login}>
								<For each={rows}>
									{(row) => {
										const elsewhere =
											row.mapped && row.project_id !== null && row.project_id !== props.project_id
												? (props.data.project_names[row.project_id] ?? "another project")
												: null;
										return (
											<option value={`https://github.com/${row.repo}`} disabled={elsewhere !== null}>
												{elsewhere === null ? row.repo : `${row.repo} → ${elsewhere}`}
											</option>
										);
									}}
								</For>
							</optgroup>
						);
					}}
				</For>
			</Select>
			<Show when={current_repo()}>
				<div class="stack stack-sm" data-testid="repo-sync-status">
					<Show
						when={missing_repo()}
						keyed
						fallback={
							<Show when={current_row()} keyed>
								{(row) => <SyncStatusLine row={row} syncing={syncing()} on_sync={sync_now} />}
							</Show>
						}
					>
						{(repo) => (
							<Banner tone="warning" size="compact">
								<span class="github-repo-mono">{repo}</span> isn't in your github app installation, so issues won't
								mirror.{" "}
								<Show when={manage_url()} keyed>
									{(url) => (
										<a class="github-inline-link" href={url} target="_blank" rel="noreferrer">
											add it on github
										</a>
									)}
								</Show>
							</Banner>
						)}
					</Show>
				</div>
			</Show>
		</div>
	);
}

function SyncStatusLine(props: { row: RepoPickerRepo; syncing: boolean; on_sync: () => void }) {
	return (
		<Show
			when={props.row.last_reconciled_at}
			keyed
			fallback={
				<p class="github-status-line">
					<Clock size={14} /> first sync pending: open issues backfill within 5 minutes
				</p>
			}
		>
			{(reconciled) => (
				<p class="github-status-line">
					<span class="github-status-text">
						<RefreshCw size={14} />
						<span>
							synced {formatRelativeTime(new Date(reconciled))} · {String(props.row.open_count ?? 0)} open issues
							mirrored
						</span>
					</span>
					<Button variant="ghost" size="sm" loading={props.syncing} data-testid="repo-sync-now" onClick={props.on_sync}>
						<RefreshCw size={14} /> sync now
					</Button>
				</p>
			)}
		</Show>
	);
}
