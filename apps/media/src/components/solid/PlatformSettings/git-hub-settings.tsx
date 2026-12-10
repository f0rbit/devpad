import { err, ok, type Result } from "@f0rbit/corpus";
import { Badge, Banner, Button, Checkbox, Collapsible, FormField, Input, Toggle } from "@f0rbit/ui";
import { createSignal, For, onMount, Show } from "solid-js";
import IslandBoundary from "@/lib/island-boundary";
import { run_task } from "@/lib/run-task";
import { getClient } from "@/utils/client";
import { format } from "@/utils/formatters";
import type { ProfileRepoVisibility, SetRepoVisibilityInput } from "@/utils/types";
import { ErrorDisplay, format_short_date, Loading, SettingRow, use_optimistic } from "@devpad/core/ui";

type Props = {
	profileId: string;
	profileSlug: string;
};

type Change = Pick<SetRepoVisibilityInput, "visible" | "commits" | "pull_requests">;

type RepoMap = Partial<Record<string, ProfileRepoVisibility>>;

const FILTER_THRESHOLD = 10;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Optimistic projection of a toggle: flips the stored-rule flags and estimates
 * the visible counts. The server listing reconciles the exact counts (a visible
 * PR keeps its own commits even with "commits" off) once the write lands.
 */
const apply_change = (repo: ProfileRepoVisibility, change: Change): ProfileRepoVisibility => ({
	...repo,
	visible: change.visible,
	commits: { ...repo.commits, enabled: change.commits, visible: change.commits ? repo.commits.total : 0 },
	pull_requests: {
		...repo.pull_requests,
		enabled: change.pull_requests,
		visible: change.pull_requests ? repo.pull_requests.total : 0,
	},
});

/** The rule write a projected repo stands for — the exact `set_repo` input the panel always sent. */
const change_of = (repo: ProfileRepoVisibility): Change => ({
	visible: repo.visible,
	commits: repo.commits.enabled,
	pull_requests: repo.pull_requests.enabled,
});

const toggle_visible = (repo: ProfileRepoVisibility): Change =>
	repo.visible
		? { visible: false, commits: false, pull_requests: false }
		: { visible: true, commits: true, pull_requests: true };

/** Turning the last type off hides the repo — "visible" with nothing to show isn't a state. */
const toggle_type = (repo: ProfileRepoVisibility, type: "commits" | "pull_requests"): Change => {
	const commits = type === "commits" ? !repo.commits.enabled : repo.commits.enabled;
	const pull_requests = type === "pull_requests" ? !repo.pull_requests.enabled : repo.pull_requests.enabled;
	return { visible: commits || pull_requests, commits, pull_requests };
};

const plural = (count: number, one: string, many: string): string => `${String(count)} ${count === 1 ? one : many}`;

const short_push_date = (iso: string): string => {
	const pushed = new Date(iso);
	if (Date.now() - pushed.getTime() < WEEK_MS) return format.relative(iso);
	return format_short_date(pushed);
};

const matches = (full_name: string, query: string): boolean =>
	query === "" || full_name.toLowerCase().includes(query.toLowerCase());

export default function GitHubSettings(props: Props) {
	return (
		<IslandBoundary component="GitHubVisibility">
			<GitHubVisibilityPanel {...props} />
		</IslandBoundary>
	);
}

function GitHubVisibilityPanel(props: Props) {
	// Rows are keyed by name (`order` holds strings), so a toggle replaces map entries without remounting rows.
	// Section placement is fixed at load: a toggled row stays where it is, keeping keyboard focus.
	const [order, setOrder] = createSignal<string[]>([]);
	const [byName, setByName] = createSignal<RepoMap>({});
	const [placedShown, setPlacedShown] = createSignal<ReadonlySet<string>>(new Set());
	const [loading, setLoading] = createSignal(true);
	const [loadError, setLoadError] = createSignal<string | null>(null);
	const [query, setQuery] = createSignal("");
	const [hiddenOpen, setHiddenOpen] = createSignal(false);
	const [highlighted, setHighlighted] = createSignal<string | null>(null);

	/** Writes the repo's rule, then re-reads the listing for the server's exact counts. */
	const write = async (
		full_name: string,
		next: ProfileRepoVisibility,
	): Promise<Result<ProfileRepoVisibility, string>> => {
		const client = getClient().media.profiles.visibility;
		const result = await client.set_repo(props.profileId, { repo: full_name, ...change_of(next) });
		if (!result.ok) return err(result.error.message);
		const listing = await client.get(props.profileId);
		if (!listing.ok) return ok(next);
		return ok(listing.value.repos.find((repo) => repo.full_name === full_name) ?? next);
	};

	const repos = use_optimistic<string, ProfileRepoVisibility, string>((full_name) => byName()[full_name], write);

	const load = async () => {
		setLoading(true);
		setLoadError(null);
		const result = await getClient().media.profiles.visibility.get(props.profileId);
		setLoading(false);
		if (!result.ok) {
			setLoadError(result.error.message);
			return;
		}
		const listed = result.value.repos;
		setByName(Object.fromEntries(listed.map((repo) => [repo.full_name, repo])));
		setOrder(listed.map((repo) => repo.full_name));
		setPlacedShown(new Set(listed.filter((repo) => repo.visible).map((repo) => repo.full_name)));
		repos.sync();
	};

	const reload = () => {
		run_task(load(), { component: "git-hub-settings", action: "load" });
	};

	onMount(reload);

	const allRepos = (): ProfileRepoVisibility[] =>
		order().flatMap((full_name) => {
			const repo = repos.value(full_name);
			return repo ? [repo] : [];
		});

	const change = (full_name: string, next: (repo: ProfileRepoVisibility) => Change) => {
		run_task(
			repos.run(full_name, (repo) => apply_change(repo, next(repo))),
			{ component: "git-hub-settings", action: "set-repo" },
		);
	};

	const jumpTo = (full_name: string) => {
		setQuery("");
		if (!placedShown().has(full_name)) setHiddenOpen(true);
		setHighlighted(full_name);
		requestAnimationFrame(() => {
			const row = document.querySelector(`[data-testid="media-visibility-row"][data-repo="${CSS.escape(full_name)}"]`);
			if (!(row instanceof HTMLElement)) return;
			row.scrollIntoView({ block: "nearest", behavior: "smooth" });
			row.querySelector<HTMLInputElement>('input[role="switch"]')?.focus({ preventScroll: true });
		});
	};

	const visibleCount = () => allRepos().filter((repo) => repo.visible).length;
	const privateShown = () => allRepos().filter((repo) => repo.visible && repo.is_private);
	const shownNames = () => order().filter((name) => placedShown().has(name) && matches(name, query()));
	const hiddenNames = () => order().filter((name) => !placedShown().has(name) && matches(name, query()));
	const previewHref = () => `/timeline?profile=${encodeURIComponent(props.profileSlug)}`;

	const row = (full_name: string) => (
		<Show when={repos.value(full_name)}>
			{(repo) => (
				<RepoRow
					repo={repo()}
					pending={repos.pending(full_name)}
					error={repos.error(full_name) ?? null}
					highlighted={highlighted() === full_name}
					onToggleVisible={() => {
						change(full_name, toggle_visible);
					}}
					onToggleType={(type) => {
						change(full_name, (current) => toggle_type(current, type));
					}}
				/>
			)}
		</Show>
	);

	return (
		<div data-testid="media-visibility-panel">
			<Collapsible
				trigger={
					<span class="row row-sm">
						<span class="platform-settings-title">what this profile shows</span>
						<Show when={order().length > 0}>
							<span class="text-faint text-xs">
								{visibleCount()} of {plural(order().length, "repo", "repos")} shown
							</span>
						</Show>
					</span>
				}
			>
				<div class="media-visibility-body stack stack-sm">
					<div class="row row-between media-wrap">
						<p class="text-subtle text-sm">New repositories are hidden until you include them.</p>
						<a href={previewHref()} class="text-sm">
							preview what this profile publishes →
						</a>
					</div>

					<Show when={privateShown().length > 0}>
						<Banner
							data-testid="media-visibility-private-warning"
							tone="warning"
							size="compact"
							title="private repos shown on forbit.dev"
						>
							<For each={privateShown()}>
								{(repo, index) => (
									<span class="text-sm">
										<button
											type="button"
											class="media-link-button font-mono text-sm"
											onClick={() => {
												jumpTo(repo.full_name);
											}}
										>
											{repo.full_name}
										</button>
										{index() < privateShown().length - 1 ? "," : ""}
									</span>
								)}
							</For>
						</Banner>
					</Show>

					<Show when={loading()}>
						<Loading size="sm" message="loading repositories…" />
					</Show>

					<Show when={!loading() && loadError()}>
						{(message) => (
							<div class="row row-sm media-wrap">
								<ErrorDisplay prefix="couldn't load repositories" message={message()} />
								<Button variant="secondary" size="sm" onClick={reload}>
									retry
								</Button>
							</div>
						)}
					</Show>

					<Show when={!loading() && !loadError()}>
						<Show
							when={order().length > 0}
							fallback={
								<p class="text-subtle text-sm">
									No repositories synced yet. Use the refresh button at the top of this card to fetch them.
								</p>
							}
						>
							<Show when={order().length > FILTER_THRESHOLD}>
								<FormField label="filter repositories" id="media-visibility-filter">
									<Input
										id="media-visibility-filter"
										type="search"
										placeholder="owner/name"
										value={query()}
										onInput={(e) => setQuery(e.currentTarget.value)}
									/>
								</FormField>
							</Show>

							<div class="stack stack-sm">
								<h4 class="platform-settings-subtitle">shown ({shownNames().length})</h4>
								<Show
									when={shownNames().length > 0}
									fallback={<p class="text-faint text-sm">Nothing shown — include a repository below.</p>}
								>
									<div class="media-repo-list">
										<For each={shownNames()}>{row}</For>
									</div>
								</Show>
							</div>

							<Show when={hiddenNames().length > 0}>
								<Collapsible
									open={hiddenOpen() || query() !== ""}
									onOpenChange={setHiddenOpen}
									trigger={<span class="platform-settings-subtitle">hidden ({hiddenNames().length})</span>}
								>
									<div class="media-repo-list">
										<For each={hiddenNames()}>{row}</For>
									</div>
								</Collapsible>
							</Show>
						</Show>
					</Show>
				</div>
			</Collapsible>
		</div>
	);
}

type RepoRowProps = {
	repo: ProfileRepoVisibility;
	pending: boolean;
	error: string | null;
	highlighted: boolean;
	onToggleVisible: () => void;
	onToggleType: (type: "commits" | "pull_requests") => void;
};

function RepoRow(props: RepoRowProps) {
	const commits = () => props.repo.commits;
	const prs = () => props.repo.pull_requests;
	const pushed = () => (props.repo.pushed_at ? `pushed ${short_push_date(props.repo.pushed_at)}` : null);
	const totals = () => `${plural(commits().total, "commit", "commits")} · ${plural(prs().total, "PR", "PRs")}`;
	// Checkbox derives its id from the label ("3 of 5 commits"), which repeats across rows — key it by repo instead.
	const type_id = (type: "commits" | "prs") =>
		`media-repo-${props.repo.full_name.replace(/[^a-zA-Z0-9-]/g, "-")}-${type}`;

	return (
		<div
			data-testid="media-visibility-row"
			data-repo={props.repo.full_name}
			data-highlighted={props.highlighted ? "true" : undefined}
			class="media-repo-row"
		>
			<SettingRow
				label={
					<span class="row row-sm media-wrap">
						<span class="text-sm">{props.repo.full_name}</span>
						<Show when={props.repo.is_private}>
							<Badge variant={props.repo.visible ? "warning" : "default"} size="sm">
								{props.repo.visible ? "private · shown" : "private"}
							</Badge>
						</Show>
					</span>
				}
				description={
					<span class="text-faint text-xs">
						{[props.repo.visible ? null : totals(), pushed()].filter(Boolean).join(" · ")}
					</span>
				}
				pending={props.pending}
				error={<Show when={props.error}>{(message) => <>couldn't save, reverted · {message()}</>}</Show>}
			>
				<Show when={props.repo.visible}>
					<span class="row row-sm media-wrap media-repo-types">
						<Checkbox
							id={type_id("commits")}
							checked={commits().enabled}
							disabled={props.pending}
							label={`${String(commits().visible)} of ${plural(commits().total, "commit", "commits")}`}
							onChange={() => {
								props.onToggleType("commits");
							}}
						/>
						<Checkbox
							id={type_id("prs")}
							checked={prs().enabled}
							disabled={props.pending}
							label={`${String(prs().visible)} of ${plural(prs().total, "PR", "PRs")}`}
							onChange={() => {
								props.onToggleType("pull_requests");
							}}
						/>
					</span>
				</Show>
				<Toggle
					size="sm"
					aria-label={`show ${props.repo.full_name}`}
					checked={props.repo.visible}
					disabled={props.pending}
					onChange={props.onToggleVisible}
				/>
			</SettingRow>
		</div>
	);
}
