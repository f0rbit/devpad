import { Badge, Button, Checkbox, Collapsible, FormField, Input, Toggle } from "@f0rbit/ui";
import { createSignal, For, onCleanup, onMount, Show } from "solid-js";
import IslandBoundary from "@/lib/island-boundary";
import { run_task } from "@/lib/run-task";
import { getClient } from "@/utils/client";
import { format } from "@/utils/formatters";
import type { ProfileRepoVisibility, SetRepoVisibilityInput } from "@/utils/types";
import { ErrorDisplay, Loading } from "../resource-state";

type Props = {
	profileId: string;
	profileSlug: string;
};

type Change = Pick<SetRepoVisibilityInput, "visible" | "commits" | "pull_requests">;

type RepoMap = Partial<Record<string, ProfileRepoVisibility>>;

const FILTER_THRESHOLD = 10;
const MOBILE_QUERY = "(max-width: 639px)";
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
	const now = new Date();
	if (now.getTime() - pushed.getTime() < WEEK_MS) return format.relative(iso);
	const same_year = pushed.getFullYear() === now.getFullYear();
	return pushed.toLocaleDateString("en", { month: "short", day: "numeric", year: same_year ? undefined : "numeric" });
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
	const [pending, setPending] = createSignal<ReadonlySet<string>>(new Set());
	const [rowErrors, setRowErrors] = createSignal<Readonly<Record<string, string>>>({});
	const [query, setQuery] = createSignal("");
	const [hiddenOpen, setHiddenOpen] = createSignal(false);
	const [highlighted, setHighlighted] = createSignal<string | null>(null);
	const [mobile, setMobile] = createSignal(false);

	const load = async () => {
		setLoading(true);
		setLoadError(null);
		const result = await getClient().media.profiles.visibility.get(props.profileId);
		setLoading(false);
		if (!result.ok) {
			setLoadError(result.error.message);
			return;
		}
		const repos = result.value.repos;
		setByName(Object.fromEntries(repos.map((repo) => [repo.full_name, repo])));
		setOrder(repos.map((repo) => repo.full_name));
		setPlacedShown(new Set(repos.filter((repo) => repo.visible).map((repo) => repo.full_name)));
	};

	const reload = () => {
		run_task(load(), { component: "git-hub-settings", action: "load" });
	};

	onMount(() => {
		reload();
		const media = window.matchMedia(MOBILE_QUERY);
		setMobile(media.matches);
		const on_change = (event: MediaQueryListEvent) => {
			setMobile(event.matches);
		};
		media.addEventListener("change", on_change);
		onCleanup(() => {
			media.removeEventListener("change", on_change);
		});
	});

	const repoOf = (full_name: string): ProfileRepoVisibility | undefined => byName()[full_name];
	const allRepos = (): ProfileRepoVisibility[] =>
		order().flatMap((full_name) => {
			const repo = repoOf(full_name);
			return repo ? [repo] : [];
		});

	const replaceRepo = (next: ProfileRepoVisibility) => {
		setByName((current) => ({ ...current, [next.full_name]: next }));
	};

	const setPendingFor = (full_name: string, on: boolean) => {
		setPending((current) => {
			const next = new Set(current);
			if (on) next.add(full_name);
			else next.delete(full_name);
			return next;
		});
	};

	const setRowError = (full_name: string, message: string | null) => {
		setRowErrors((current) => {
			const { [full_name]: _previous, ...rest } = current;
			return message === null ? rest : { ...rest, [full_name]: message };
		});
	};

	const save = async (previous: ProfileRepoVisibility, change: Change) => {
		const full_name = previous.full_name;
		replaceRepo(apply_change(previous, change));
		setPendingFor(full_name, true);
		setRowError(full_name, null);

		const result = await getClient().media.profiles.visibility.set_repo(props.profileId, {
			repo: full_name,
			...change,
		});

		if (!result.ok) {
			replaceRepo(previous);
			setPendingFor(full_name, false);
			setRowError(full_name, `Couldn't save — ${result.error.message}`);
			return;
		}

		const listing = await getClient().media.profiles.visibility.get(props.profileId);
		setPendingFor(full_name, false);
		if (!listing.ok) return;
		const fresh = listing.value.repos.find((repo) => repo.full_name === full_name);
		if (fresh) replaceRepo(fresh);
	};

	const change = (full_name: string, next: (repo: ProfileRepoVisibility) => Change) => {
		const repo = repoOf(full_name);
		if (!repo) return;
		run_task(save(repo, next(repo)), { component: "git-hub-settings", action: "set-repo" });
	};

	const jumpTo = (full_name: string) => {
		setQuery("");
		if (!placedShown().has(full_name)) setHiddenOpen(true);
		setHighlighted(full_name);
		requestAnimationFrame(() => {
			const row = document.querySelector(`[data-testid="media-visibility-row"][data-repo="${CSS.escape(full_name)}"]`);
			if (!(row instanceof HTMLElement)) return;
			row.scrollIntoView({ block: "nearest", behavior: "smooth" });
			row.querySelector("input")?.focus({ preventScroll: true });
		});
	};

	const visibleCount = () => allRepos().filter((repo) => repo.visible).length;
	const privateShown = () => allRepos().filter((repo) => repo.visible && repo.is_private);
	const shownNames = () => order().filter((name) => placedShown().has(name) && matches(name, query()));
	const hiddenNames = () => order().filter((name) => !placedShown().has(name) && matches(name, query()));
	const previewHref = () => `/timeline?profile=${encodeURIComponent(props.profileSlug)}`;
	const listStyle = () => (mobile() ? { "max-height": "none" } : { "max-height": "480px" });

	const row = (full_name: string) => (
		<Show when={repoOf(full_name)}>
			{(repo) => (
				<RepoRow
					repo={repo()}
					pending={pending().has(full_name)}
					error={rowErrors()[full_name] ?? null}
					highlighted={highlighted() === full_name}
					mobile={mobile()}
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
						<span class="settings-title">What this profile shows</span>
						<Show when={order().length > 0}>
							<span class="text-muted text-xs">
								{visibleCount()} of {plural(order().length, "repo", "repos")} shown
							</span>
						</Show>
					</span>
				}
			>
				<div class="settings-content stack stack-sm" style={mobile() ? { "padding-left": "0" } : {}}>
					<div class="row row-between" style={{ "flex-wrap": "wrap" }}>
						<p class="text-muted text-sm">New repositories are hidden until you include them.</p>
						<a href={previewHref()} class="text-sm">
							Preview what this profile publishes →
						</a>
					</div>

					<Show when={privateShown().length > 0}>
						<div data-testid="media-visibility-private-warning" class="row row-sm" style={{ "flex-wrap": "wrap" }}>
							<Badge variant="warning">Private repos shown on forbit.dev:</Badge>
							<For each={privateShown()}>
								{(repo, index) => (
									<span class="text-sm">
										<button
											type="button"
											class="font-mono text-sm interactive-color"
											style={{ background: "none", border: "none", padding: "0", cursor: "pointer", color: "inherit" }}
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
						</div>
					</Show>

					<Show when={loading()}>
						<Loading size="sm" message="Loading repositories..." />
					</Show>

					<Show when={!loading() && loadError()}>
						{(message) => (
							<div class="row row-sm" style={{ "flex-wrap": "wrap" }}>
								<ErrorDisplay prefix="Failed to load repositories" message={message()} />
								<Button variant="secondary" size="sm" onClick={reload}>
									Retry
								</Button>
							</div>
						)}
					</Show>

					<Show when={!loading() && !loadError()}>
						<Show
							when={order().length > 0}
							fallback={
								<p class="text-muted text-sm">
									No repositories synced yet. Use the refresh button at the top of this card to fetch them.
								</p>
							}
						>
							<Show when={order().length > FILTER_THRESHOLD}>
								<FormField label="Filter repositories" id="media-visibility-filter">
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
								<h6 class="text-muted font-medium text-sm">Shown ({shownNames().length})</h6>
								<Show
									when={shownNames().length > 0}
									fallback={<p class="text-faint text-sm">Nothing shown — include a repository below.</p>}
								>
									<div class="repo-list" style={listStyle()}>
										<For each={shownNames()}>{row}</For>
									</div>
								</Show>
							</div>

							<Show when={hiddenNames().length > 0}>
								<Collapsible
									open={hiddenOpen() || query() !== ""}
									onOpenChange={setHiddenOpen}
									trigger={<span class="text-muted font-medium text-sm">Hidden ({hiddenNames().length})</span>}
								>
									<div class="repo-list" style={listStyle()}>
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
	mobile: boolean;
	onToggleVisible: () => void;
	onToggleType: (type: "commits" | "pull_requests") => void;
};

function RepoRow(props: RepoRowProps) {
	const commits = () => props.repo.commits;
	const prs = () => props.repo.pull_requests;

	return (
		<div
			data-testid="media-visibility-row"
			data-repo={props.repo.full_name}
			class="stack stack-sm"
			style={{
				padding: "6px 4px",
				"border-radius": "4px",
				outline: props.highlighted ? "1px solid var(--accent)" : "none",
			}}
		>
			<div class="row row-between" style={{ "flex-wrap": "wrap" }}>
				<div class="row row-sm">
					<Toggle
						size="sm"
						checked={props.repo.visible}
						disabled={props.pending}
						label={props.repo.full_name}
						onChange={props.onToggleVisible}
					/>
					<Show when={props.repo.is_private}>
						<Badge variant={props.repo.visible ? "warning" : "default"}>private</Badge>
					</Show>
				</div>
				<Show when={props.repo.pushed_at}>
					{(pushed_at) => <span class="text-faint text-xs">pushed {short_push_date(pushed_at())}</span>}
				</Show>
			</div>
			<Show
				when={props.repo.visible}
				fallback={
					<p class="text-faint text-xs" style={{ "padding-left": props.mobile ? "1rem" : "2.5rem" }}>
						{plural(commits().total, "commit", "commits")} · {plural(prs().total, "PR", "PRs")}
					</p>
				}
			>
				<div
					class={props.mobile ? "row row-sm" : "row row-lg"}
					style={{ "padding-left": props.mobile ? "1rem" : "2.5rem", "flex-wrap": "wrap" }}
				>
					<Checkbox
						checked={commits().enabled}
						disabled={props.pending}
						label={`${String(commits().visible)} of ${plural(commits().total, "commit", "commits")}`}
						onChange={() => {
							props.onToggleType("commits");
						}}
					/>
					<Checkbox
						checked={prs().enabled}
						disabled={props.pending}
						label={`${String(prs().visible)} of ${plural(prs().total, "PR", "PRs")}`}
						onChange={() => {
							props.onToggleType("pull_requests");
						}}
					/>
				</div>
			</Show>
			<Show when={props.error}>{(message) => <ErrorDisplay class="text-xs" message={message()} />}</Show>
		</div>
	);
}
