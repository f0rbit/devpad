import { getBrowserClient } from "@devpad/core/ui/client";
import type { GithubInstallationSummary, GithubRepoSyncRow } from "@devpad/schema/github";
import {
	Avatar,
	Badge,
	Banner,
	Button,
	Chevron,
	Modal,
	ModalBody,
	ModalFooter,
	ModalHeader,
	ModalTitle,
	Section,
	Select,
} from "@f0rbit/ui";
import ExternalLink from "lucide-solid/icons/external-link";
import { createSignal, For, onMount, Show } from "solid-js";
import GithubIcon from "@/components/solid/github-icon";
import IslandBoundary from "@/components/solid/pipelines/island-boundary";
import { run_task } from "@/lib/run-task";
import { formatRelativeTime } from "@/utils/time-utils";

/** The `ClaimErrorCode` union the callback route redirects back with. */
const CLAIM_ERROR_CODES = [
	"not_configured",
	"invalid_state",
	"session_mismatch",
	"token_exchange_failed",
	"github_identity_mismatch",
	"installation_not_accessible",
	"not_org_admin",
	"installation_already_claimed",
	"provider_failed",
] as const;

type ClaimErrorCode = (typeof CLAIM_ERROR_CODES)[number];

const CALLBACK_ERROR_COPY: Partial<Record<ClaimErrorCode, string>> = {
	not_org_admin:
		"couldn't connect that organisation: connecting needs the org admin role. ask an admin to connect it from their devpad account.",
	installation_already_claimed:
		"that installation is already connected to another devpad account. disconnect it there first.",
	github_identity_mismatch:
		"the github account you authorised isn't the one you sign in to devpad with. switch github accounts and try again.",
};

const open_issues_suffix = (count: number | null): string =>
	count === null ? "" : ` · ${String(count)} open issue${count === 1 ? "" : "s"}`;

export type GithubConnectProps = {
	/** `?github=connected` / `?github_error=<code>`, read at SSR. `null` = no callback in this load. */
	callback: { kind: "connected" | "error"; code: string } | null;
	/** Whether the github app is configured on this environment (from `GET /github/app`). */
	configured: boolean;
	/** The caller's claimed installations; `null` = the SSR fetch degraded to empty. */
	installations: GithubInstallationSummary[] | null;
	/** The user's projects, slimmed: labels, the link filter, and the id the link write fetches the full row by. */
	projects: { id: string; name: string; project_id: string; repo_id: number | null }[] | null;
};

export default function GithubConnect(props: GithubConnectProps) {
	return (
		<IslandBoundary component="GithubConnect">
			<GithubConnectContent {...props} />
		</IslandBoundary>
	);
}

function GithubConnectContent(props: GithubConnectProps) {
	const client = getBrowserClient();
	const [installations, set_installations] = createSignal<GithubInstallationSummary[]>(props.installations ?? []);
	const [connecting, set_connecting] = createSignal(false);
	const [connect_error, set_connect_error] = createSignal<string | null>(null);
	const [banner_open, set_banner_open] = createSignal(props.callback !== null);
	const [disconnect_target, set_disconnect_target] = createSignal<GithubInstallationSummary | null>(null);
	const [disconnect_error, set_disconnect_error] = createSignal<string | null>(null);
	const [disconnecting, set_disconnecting] = createSignal(false);
	const [result_banner, set_result_banner] = createSignal<{
		login: string;
		detached: number;
		uninstall_url: string;
	} | null>(null);

	onMount(() => {
		if (props.callback) history.replaceState(null, "", "/account");
	});

	/**
	 * Connect is a real browser navigation: `GET /api/v1/github/app` sets the
	 * single-use nonce cookie the claim callback verifies, so the button must
	 * hit that endpoint from the browser first and only then leave for
	 * github.com. The SSR-fetched state is for display only.
	 */
	const connect = () => {
		if (connecting()) return;
		set_connecting(true);
		set_connect_error(null);
		run_task(
			client.github.app().then((result) => {
				if (!result.ok) {
					set_connecting(false);
					set_connect_error(`couldn't start the github connect flow: ${result.error.message}`);
					return;
				}
				if (!result.value.configured) {
					set_connecting(false);
					set_connect_error("the github app isn't set up on this environment.");
					return;
				}
				window.location.assign(result.value.install_url);
			}),
			{ component: "github-connect", action: "connect" },
		);
	};

	const refresh_installations = () => {
		run_task(
			client.github.installations.list().then((result) => {
				if (result.ok) set_installations(result.value);
			}),
			{ component: "github-connect", action: "refresh" },
		);
	};

	const confirm_disconnect = async (): Promise<void> => {
		const target = disconnect_target();
		if (!target) return;
		set_disconnect_error(null);
		set_disconnecting(true);
		const result = await client.github.installations.disconnect(target.installation_id);
		set_disconnecting(false);
		if (!result.ok) {
			set_disconnect_error(result.error.message);
			return;
		}
		set_installations((previous) =>
			previous.filter((installation) => installation.installation_id !== target.installation_id),
		);
		set_result_banner({
			login: target.account_login,
			detached: result.value.detached,
			uninstall_url: result.value.uninstall_url,
		});
		set_disconnect_target(null);
	};

	const callback_banner = () => {
		if (!banner_open() || props.callback === null) return null;
		if (props.callback.kind === "connected") {
			const newest = [...installations()]
				.filter((installation) => installation.claimed_at !== null)
				.toSorted((a, b) => (b.claimed_at ?? "").localeCompare(a.claimed_at ?? ""))
				.at(0);
			const next_step = newest !== undefined && newest.unmapped_count > 0 ? " link repos to projects below." : "";
			return {
				code: "connected",
				tone: "success" as const,
				title: newest
					? `connected ${newest.account_login}. ${String(newest.repo_count)} repos, ${String(newest.mapped_count)} linked to projects.${next_step} first sync runs within 5 minutes.`
					: "connected github. first sync runs within 5 minutes.",
			};
		}
		return {
			code: props.callback.code,
			tone: "error" as const,
			title:
				CALLBACK_ERROR_COPY[props.callback.code as ClaimErrorCode] ??
				`couldn't connect github (${props.callback.code}). try again.`,
		};
	};

	const header_action = () => {
		if (!props.configured) return null;
		return installations().length > 0 ? (
			<Button variant="secondary" size="sm" loading={connecting()} data-testid="github-add-account" onClick={connect}>
				<GithubIcon size={16} /> add account
			</Button>
		) : (
			<Button variant="primary" loading={connecting()} data-testid="github-connect-button" onClick={connect}>
				<GithubIcon size={16} /> connect github
			</Button>
		);
	};

	return (
		<Section
			title={<span class="page-section-title">github</span>}
			level={2}
			actions={header_action()}
			data-testid="github-section"
		>
			<div class="stack stack-sm">
				<Show when={callback_banner()} keyed>
					{(banner) => (
						<Banner
							tone={banner.tone}
							title={banner.title}
							onDismiss={() => {
								set_banner_open(false);
							}}
							data-testid="github-callback-banner"
							data-code={banner.code}
						/>
					)}
				</Show>
				<Show when={result_banner()} keyed>
					{(result) => (
						<Banner
							tone="neutral"
							size="compact"
							onDismiss={() => {
								set_result_banner(null);
							}}
							data-testid="github-disconnect-result"
						>
							{`disconnected ${result.login}. ${String(result.detached)} tasks detached.`}{" "}
							<a class="github-inline-link" href={result.uninstall_url} target="_blank" rel="noreferrer">
								uninstall on github
							</a>
						</Banner>
					)}
				</Show>
				<Show when={connect_error()} keyed>
					{(message) => (
						<Banner
							tone="error"
							size="compact"
							title={message}
							onDismiss={() => {
								set_connect_error(null);
							}}
						/>
					)}
				</Show>
				<Show
					when={installations().length > 0}
					fallback={
						<Show
							when={props.configured}
							fallback={
								<p class="text-sm text-faint" data-testid="github-not-configured">
									the github app isn't set up on this environment. connect github on devpad.tools.
								</p>
							}
						>
							<p class="text-sm text-faint" data-testid="github-not-connected">
								mirror issues from your repos into projects, and let agents file issues upstream. the app reads issues,
								contents and metadata, and writes issues.
							</p>
						</Show>
					}
				>
					<div class="stack stack-sm">
						<For each={installations()}>
							{(installation) => (
								<InstallationRow
									installation={installation}
									projects={props.projects ?? []}
									client={client}
									on_link_done={refresh_installations}
									on_disconnect={() => {
										set_disconnect_target(installation);
									}}
								/>
							)}
						</For>
					</div>
				</Show>
			</div>

			<Modal
				open={disconnect_target() !== null}
				onClose={() => {
					set_disconnect_target(null);
					set_disconnect_error(null);
				}}
				data-testid="github-disconnect-modal"
			>
				<ModalHeader>
					<ModalTitle>{`disconnect ${disconnect_target()?.account_login ?? ""}?`}</ModalTitle>
				</ModalHeader>
				<ModalBody>
					<div class="stack stack-sm">
						<p class="text-sm">
							{(disconnect_target()?.repo_count ?? 0) === 0
								? "devpad stops syncing this account."
								: `devpad stops syncing its ${String(disconnect_target()?.repo_count ?? 0)} repos.`}{" "}
							mirrored tasks become ordinary tasks and keep their issue links. the app stays installed on github until
							you uninstall it there.
						</p>
						<Show when={disconnect_error()} keyed>
							{(message) => (
								<Banner tone="error" size="compact">
									{message}
								</Banner>
							)}
						</Show>
					</div>
				</ModalBody>
				<ModalFooter>
					<Button
						variant="ghost"
						onClick={() => {
							set_disconnect_target(null);
							set_disconnect_error(null);
						}}
					>
						cancel
					</Button>
					<Button
						variant="primary"
						tone="error"
						loading={disconnecting()}
						onClick={() => {
							run_task(confirm_disconnect(), { component: "github-connect", action: "disconnect" });
						}}
					>
						disconnect
					</Button>
				</ModalFooter>
			</Modal>
		</Section>
	);
}

type InstallationRowProps = {
	installation: GithubInstallationSummary;
	projects: NonNullable<GithubConnectProps["projects"]>;
	client: ReturnType<typeof getBrowserClient>;
	on_link_done: () => void;
	on_disconnect: () => void;
};

function InstallationRow(props: InstallationRowProps) {
	const [repos, set_repos] = createSignal<GithubRepoSyncRow[] | "loading" | null>(null);
	// First-connect UX: the list starts expanded whenever repos are still
	// unlinked, so a new user lands on the linking UI instead of a collapsed row.
	const [open, set_open] = createSignal(props.installation.unmapped_count > 0);
	const [linking, set_linking] = createSignal<number | null>(null);
	const [link_error, set_link_error] = createSignal<string | null>(null);
	const installation = () => props.installation;
	const suspended = () => installation().suspended_at !== null;

	const repo_part = () => {
		const count = installation().repo_count;
		if (count === 0) return "no repos yet";
		return installation().repository_selection === "all"
			? `all repos · ${String(count)}`
			: `${String(count)} selected repos`;
	};
	const meta_line = () =>
		suspended()
			? `${repo_part()} · sync paused until unsuspended on github`
			: `${repo_part()} · ${String(installation().mapped_count)} linked to projects · ${String(installation().unmapped_count)} not linked`;

	const load_repos = () => {
		if (repos() !== null) return;
		set_repos("loading");
		run_task(
			props.client.github.installations.repos(installation().installation_id).then((result) => {
				if (result.ok) set_repos(result.value);
				else {
					set_repos(null);
					set_link_error(`couldn't load the repos: ${result.error.message}`);
				}
			}),
			{ component: "github-connect", action: "load-repos" },
		);
	};

	const toggle_repos = () => {
		const next = !open();
		set_open(next);
		if (next) load_repos();
	};

	// Auto-expanded rows load their list on mount; the toggle only fetches after that.
	onMount(() => {
		if (open()) load_repos();
	});

	const linkable_projects = () => props.projects.filter((project) => project.repo_id === null);

	const link_repo = (repo: GithubRepoSyncRow, project_row_id: string) => {
		const slim = props.projects.find((candidate) => candidate.id === project_row_id);
		if (!slim) return;
		set_linking(repo.repo_id);
		set_link_error(null);
		run_task(
			(async () => {
				// The SSR payload is slim (labels only); the link write needs the
				// full current row, so fetch it fresh before the upsert.
				const found = await props.client.projects.find(slim.id);
				if (!found.ok || found.value === null) {
					set_linking(null);
					set_link_error(`couldn't link ${repo.repo}: the project couldn't be loaded`);
					return;
				}
				const project = found.value;
				const result = await props.client.projects.upsert({
					id: project.id,
					project_id: project.project_id,
					name: project.name,
					description: project.description,
					specification: project.specification,
					repo_url: `https://github.com/${repo.repo}`,
					repo_id: repo.repo_id,
					icon_url: project.icon_url,
					status: project.status,
					visibility: project.visibility,
					deleted: false,
					link_url: project.link_url,
					link_text: project.link_text,
					current_version: project.current_version,
				});
				set_linking(null);
				if (!result.ok) {
					set_link_error(`couldn't link ${repo.repo}: ${result.error.message}`);
					return;
				}
				props.on_link_done();
				const refreshed = await props.client.github.installations.repos(installation().installation_id);
				if (refreshed.ok) set_repos(refreshed.value);
			})(),
			{ component: "github-connect", action: "link-repo" },
		);
	};

	const sorted_repos = () => {
		const rows = repos();
		if (rows === null || rows === "loading") return [];
		return [...rows].toSorted((a, b) => Number(a.mapped) - Number(b.mapped) || a.repo.localeCompare(b.repo));
	};

	const repo_row_meta = (repo: GithubRepoSyncRow) => {
		if (!repo.mapped) {
			const issues =
				repo.open_count === null ? "" : ` · ${String(repo.open_count)} open issue${repo.open_count === 1 ? "" : "s"}`;
			return `not linked${issues}`;
		}
		const name =
			repo.project_id !== null
				? (props.projects.find((candidate) => candidate.id === repo.project_id)?.name ?? "project")
				: "project";
		const synced = repo.last_reconciled_at
			? `synced ${formatRelativeTime(new Date(repo.last_reconciled_at))}`
			: "first sync pending";
		return `→ ${name}${open_issues_suffix(repo.open_count)} · ${synced}`;
	};

	return (
		<div class="stack stack-sm">
			<div class="github-installation" data-testid="github-installation" data-login={installation().account_login}>
				<Avatar
					name={installation().account_login}
					class={installation().account_type === "Organization" ? "github-avatar-square" : undefined}
				/>
				<div class="github-installation-text">
					<span class="row row-sm github-installation-name">
						<span>{installation().account_login}</span>
						<Badge>{installation().account_type === "Organization" ? "org" : "user"}</Badge>
						<Show when={suspended()}>
							<Badge variant="warning">suspended</Badge>
						</Show>
					</span>
					<span class="github-repo-meta">{meta_line()}</span>
				</div>
				<span class="github-installation-actions">
					<Show when={installation().unmapped_count > 0}>
						<Button variant="ghost" size="sm" data-testid="github-repos-toggle" onClick={toggle_repos}>
							{open() ? "hide repos" : "show repos"} <Chevron expanded={open()} size={14} />
						</Button>
					</Show>
					<a class="btn btn-ghost btn-sm" href={installation().manage_url} target="_blank" rel="noreferrer">
						manage on github <ExternalLink size={14} />
					</a>
					<Button variant="ghost" tone="error" size="sm" onClick={props.on_disconnect}>
						disconnect
					</Button>
				</span>
			</div>
			<Show when={open()}>
				<div class="github-repo-list" data-testid="github-repos-expanded">
					<Show when={repos() === "loading"}>
						<p class="github-repo-meta">loading repos…</p>
					</Show>
					<For each={sorted_repos()}>
						{(repo) => (
							<div class="github-repo-row" data-testid="github-repo-row" data-repo={repo.repo}>
								<div class="github-repo-row-grow">
									<span class="github-repo-mono">{repo.repo}</span>
									<span class="github-repo-meta">{repo_row_meta(repo)}</span>
								</div>
								<Show when={!repo.mapped}>
									<Select
										class="github-repo-select"
										data-testid="github-link-select"
										value=""
										disabled={linking() !== null}
										onChange={(e) => {
											link_repo(repo, e.currentTarget.value);
										}}
									>
										<option value="" disabled>
											link to project…
										</option>
										<For each={linkable_projects()}>
											{(project) => <option value={project.id}>{project.name}</option>}
										</For>
									</Select>
								</Show>
							</div>
						)}
					</For>
					<Show when={link_error()} keyed>
						{(message) => (
							<Banner tone="error" size="compact">
								{message}
							</Banner>
						)}
					</Show>
				</div>
			</Show>
		</div>
	);
}
