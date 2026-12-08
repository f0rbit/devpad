import IslandBoundary from "@/lib/island-boundary";
import { Badge, Button, Empty } from "@f0rbit/ui";
import ArrowBigUp from "lucide-solid/icons/arrow-big-up";
import ChevronDown from "lucide-solid/icons/chevron-down";
import ChevronRight from "lucide-solid/icons/chevron-right";
import GitCommit from "lucide-solid/icons/git-commit-horizontal";
import GitPullRequest from "lucide-solid/icons/git-pull-request";
import MessageSquareText from "lucide-solid/icons/message-square-text";
import Reply from "lucide-solid/icons/reply";
import { createContext, createResource, createSignal, For, Match, Show, Switch, useContext } from "solid-js";
import { isServer } from "solid-js/web";
import { run_task } from "@/lib/run-task";
import { getClient } from "@/utils/client";
import { format } from "@/utils/formatters";
import type {
	CommitGroup,
	PRCommit,
	ProfileTimelineResponse,
	PullRequestPayload,
	TimelineGroup,
	TimelineItem,
} from "@/utils/types";
import { ErrorDisplay, ResourceState } from "@devpad/core/ui";

const GithubUsernamesContext = createContext<string[]>([]);

const stripOwnerPrefix = (repo: string, usernames: string[]): string => {
	const [owner, name] = repo.split("/");
	if (!owner || !name) return repo;
	if (usernames.some((u) => u.toLowerCase() === owner.toLowerCase())) return name;
	return repo;
};

/** One fetched slice of the profile timeline: whole date groups plus the cursor for the next (older) slice. */
export type TimelinePage = {
	groups: TimelineGroup[];
	next_before: string | null;
};

export const page_of = (response: ProfileTimelineResponse): TimelinePage => ({
	groups: response.data.groups,
	next_before: response.meta.has_more ? response.meta.next_before : null,
});

type TimelineListProps = {
	profileSlug?: string | null;
	initialPage?: TimelinePage;
};

export default function TimelineList(props: TimelineListProps) {
	return (
		<IslandBoundary component="TimelineList">
			<TimelineListContent {...props} />
		</IslandBoundary>
	);
}

function TimelineListContent(props: TimelineListProps) {
	// SSR data (even an empty page) means the first page is already here.
	const hasSSRData = props.initialPage !== undefined;

	const [data] = createResource(
		() => (hasSSRData ? null : props.profileSlug),
		async (slug): Promise<TimelinePage | null> => {
			if (isServer) return null;
			if (!slug) return null;
			const result = await getClient().media.profiles.timeline(slug);
			if (!result.ok) throw new Error(result.error.message);
			return page_of(result.value);
		},
		{ initialValue: props.initialPage },
	);

	const [older, setOlder] = createSignal<TimelinePage[]>([]);
	const [loadingMore, setLoadingMore] = createSignal(false);
	const [moreError, setMoreError] = createSignal<string | null>(null);

	const nextBefore = (): string | null => {
		const pages = older();
		const last = pages.at(-1);
		if (last) return last.next_before;
		return data()?.next_before ?? null;
	};

	const loadOlder = async () => {
		const slug = props.profileSlug;
		const before = nextBefore();
		if (!slug || !before) return;
		setLoadingMore(true);
		setMoreError(null);
		const result = await getClient().media.profiles.timeline(slug, { before });
		setLoadingMore(false);
		if (!result.ok) {
			setMoreError(result.error.message);
			return;
		}
		setOlder((pages) => [...pages, page_of(result.value)]);
	};

	const profileSlug = () => props.profileSlug;

	return (
		<Show when={profileSlug()} fallback={<NoProfileSelected />}>
			<div class="media-timeline">
				<ResourceState resource={data} loadingMessage="Loading timeline..." errorPrefix="Failed to load timeline">
					{(first) => (
						<GithubUsernamesContext.Provider value={[]}>
							<div class="stack">
								<TimelineGroups groups={[...first.groups, ...older().flatMap((page) => page.groups)]} />
								<Show when={moreError()}>
									{(message) => <ErrorDisplay message={message()} prefix="Failed to load older activity" />}
								</Show>
								<Show when={nextBefore()}>
									<div class="row" style={{ "justify-content": "center" }}>
										<Button
											data-testid="media-timeline-load-older"
											variant="secondary"
											size="sm"
											loading={loadingMore()}
											disabled={loadingMore()}
											onClick={() => {
												run_task(loadOlder(), { component: "timeline-list", action: "load-older" });
											}}
										>
											Load older activity
										</Button>
									</div>
								</Show>
							</div>
						</GithubUsernamesContext.Provider>
					)}
				</ResourceState>
			</div>
		</Show>
	);
}

function NoProfileSelected() {
	return (
		<div class="media-timeline">
			<Empty title="No profile selected" description="Please select a profile to view your timeline.">
				<a href="/connections">Go to Connections</a>
			</Empty>
		</div>
	);
}

type TimelineGroupsProps = {
	groups: TimelineGroup[];
};

const entry_time = (entry: TimelineItem | CommitGroup): number =>
	new Date(entry.type === "commit_group" ? (entry.commits[0]?.timestamp ?? entry.date) : entry.timestamp).getTime();

const newest_first = (items: (TimelineItem | CommitGroup)[]): (TimelineItem | CommitGroup)[] =>
	items.toSorted((a, b) => entry_time(b) - entry_time(a));

/** Date groups render as `display: contents` wrappers so the flat timeline layout is unchanged. */
function TimelineGroups(props: TimelineGroupsProps) {
	const hasItems = () => props.groups.some((group) => group.items.length > 0);

	return (
		<Show when={hasItems()} fallback={<EmptyTimeline />}>
			<div class="media-timeline-flat">
				<For each={props.groups}>
					{(group) => (
						<div data-testid="media-timeline-group" data-date={group.date} style={{ display: "contents" }}>
							<For each={newest_first(group.items)}>{(item) => <TimelineEntry item={item} />}</For>
						</div>
					)}
				</For>
			</div>
		</Show>
	);
}

function EmptyTimeline() {
	return (
		<Empty
			title="No timeline data yet"
			description="Your timeline will populate once you connect platforms and run a sync."
		>
			<a href="/connections" class="btn btn-primary">
				Connect Platforms
			</a>
			<p class="text-sm text-faint" style={{ "margin-top": "1rem" }}>
				Data syncs automatically every 5 minutes.
			</p>
		</Empty>
	);
}

type TimelineEntryProps = {
	item: TimelineItem | CommitGroup;
};

function TimelineEntry(props: TimelineEntryProps) {
	return (
		<Switch>
			<Match when={props.item.type === "commit_group"}>
				<CommitGroupRow group={props.item as CommitGroup} />
			</Match>
			<Match when={props.item.type === "pull_request"}>
				<PullRequestRow item={props.item as TimelineItem} />
			</Match>
			<Match when={props.item.type === "commit"}>
				<CommitRow item={props.item as TimelineItem} />
			</Match>
			<Match when={props.item.type === "post" && props.item.platform === "reddit"}>
				<RedditPostRow item={props.item as TimelineItem} />
			</Match>
			<Match when={props.item.type === "comment" && props.item.platform === "reddit"}>
				<RedditCommentRow item={props.item as TimelineItem} />
			</Match>
			<Match when={true}>
				<GenericRow item={props.item as TimelineItem} />
			</Match>
		</Switch>
	);
}

function CommitGroupRow(props: { group: CommitGroup }) {
	const [expanded, setExpanded] = createSignal(false);
	const githubUsernames = useContext(GithubUsernamesContext);
	const firstCommit = () => props.group.commits[0];
	const shouldCollapse = () => props.group.commits.length > 8;
	const displayRepo = () => stripOwnerPrefix(props.group.repo, githubUsernames);

	return (
		<div class="media-timeline-row">
			<div class="media-timeline-icon">
				<GitCommit size={16} />
			</div>
			<div class="stack stack-sm" style={{ gap: "0.25rem", flex: 1, "min-width": 0 }}>
				<span class="text-xs text-faint shrink-0" style={{ "white-space": "nowrap" }}>
					{format.relative(firstCommit().timestamp)}
				</span>
				<div class="row row-between items-start" style={{ gap: "1rem" }}>
					<span class="inline-flex items-baseline">
						<span class="text-muted font-medium">{displayRepo()}</span>
						<Show when={props.group.branch}>
							<span class="text-faint font-medium">{`:${props.group.branch}`}</span>
						</Show>
					</span>
				</div>
				<Show
					when={shouldCollapse()}
					fallback={
						<div class="media-timeline-nested-list">
							<For each={props.group.commits}>{(commit) => <NestedCommitRow commit={commit} />}</For>
						</div>
					}
				>
					<button
						class="inline-flex text-xs text-faint"
						style={{
							background: "none",
							border: "none",
							padding: "0",
							font: "inherit",
							cursor: "pointer",
							gap: "0.25rem",
						}}
						onClick={() => setExpanded(!expanded())}
					>
						<Show when={expanded()} fallback={<ChevronRight size={16} />}>
							<ChevronDown size={16} />
						</Show>
						<span>{props.group.commits.length} commits</span>
					</button>
					<Show when={expanded()}>
						<div class="media-timeline-nested-list">
							<For each={props.group.commits}>{(commit) => <NestedCommitRow commit={commit} />}</For>
						</div>
					</Show>
				</Show>
			</div>
		</div>
	);
}

function NestedCommitRow(props: { commit: TimelineItem }) {
	const payload = () => props.commit.payload as { sha?: string };

	return (
		<div class="row items-baseline" style={{ padding: "0.125rem 0.5rem", "font-size": "0.8125rem" }}>
			<code class="text-xs text-faint font-mono shrink-0">{payload().sha?.slice(0, 7)}</code>
			<Show when={props.commit.url} fallback={<span class="text-muted truncate">{props.commit.title}</span>}>
				<a href={props.commit.url} target="_blank" rel="noopener noreferrer" class="text-muted truncate">
					{props.commit.title}
				</a>
			</Show>
		</div>
	);
}

function PullRequestRow(props: { item: TimelineItem }) {
	const [expanded, setExpanded] = createSignal(false);
	const githubUsernames = useContext(GithubUsernamesContext);
	const payload = () => props.item.payload as PullRequestPayload;
	const commits = () => payload().commits;
	const hasCommits = () => commits().length > 0;
	const displayRepo = () => stripOwnerPrefix(payload().repo, githubUsernames);

	const stateClass = () => {
		switch (payload().state) {
			case "merged":
				return "media-timeline-state-merged";
			case "open":
				return "media-timeline-state-open";
			case "closed":
				return "media-timeline-state-closed";
			default:
				return "";
		}
	};

	return (
		<div class="media-timeline-row">
			<div class="media-timeline-icon media-timeline-icon-pr">
				<GitPullRequest size={16} />
			</div>
			<div class="stack stack-sm" style={{ gap: "0.25rem", flex: 1, "min-width": 0 }}>
				<div class="row row-sm items-center text-xs" style={{ gap: "0.375rem" }}>
					<span class="text-faint shrink-0" style={{ "white-space": "nowrap" }}>
						{format.relative(props.item.timestamp)}
					</span>
					<span class="text-faint">·</span>
					<span class={`media-timeline-state ${stateClass()}`}>{payload().state}</span>
				</div>
				<div class="row row-between items-start" style={{ gap: "1rem" }}>
					<div class="row items-center flex-wrap min-w-0">
						<Show when={props.item.url} fallback={<span class="text-muted font-medium">{props.item.title}</span>}>
							<a href={props.item.url} target="_blank" rel="noopener noreferrer" class="text-muted font-medium">
								{props.item.title}
							</a>
						</Show>
					</div>
				</div>
				<div class="row items-baseline text-xs text-faint">
					<span>{displayRepo()}</span>
					<span>·</span>
					<span>#{payload().number}</span>
					<span>·</span>
					<span class="font-mono">
						{payload().head_ref} → {payload().base_ref}
					</span>
				</div>
				<Show when={hasCommits()}>
					<Show
						when={commits().length > 8}
						fallback={
							<div class="media-timeline-nested-list">
								<For each={commits()}>{(commit) => <PRCommitRow commit={commit} />}</For>
							</div>
						}
					>
						<button
							class="inline-flex text-xs text-faint"
							style={{
								background: "none",
								border: "none",
								padding: "0",
								font: "inherit",
								cursor: "pointer",
								gap: "0.25rem",
							}}
							onClick={() => setExpanded(!expanded())}
						>
							<Show when={expanded()} fallback={<ChevronRight size={16} />}>
								<ChevronDown size={16} />
							</Show>
							<span>{commits().length} commits</span>
						</button>
						<Show when={expanded()}>
							<div class="media-timeline-nested-list">
								<For each={commits()}>{(commit) => <PRCommitRow commit={commit} />}</For>
							</div>
						</Show>
					</Show>
				</Show>
			</div>
		</div>
	);
}

function PRCommitRow(props: { commit: PRCommit }) {
	const truncatedMessage = () => {
		const firstLine = props.commit.message.split("\n")[0] ?? "";
		return firstLine.length > 72 ? `${firstLine.slice(0, 69)}...` : firstLine;
	};

	return (
		<div class="row items-baseline" style={{ padding: "0.125rem 0.5rem", "font-size": "0.8125rem" }}>
			<code class="text-xs text-faint font-mono shrink-0">{props.commit.sha.slice(0, 7)}</code>
			<Show when={props.commit.url} fallback={<span class="text-muted truncate">{truncatedMessage()}</span>}>
				<a href={props.commit.url} target="_blank" rel="noopener noreferrer" class="text-muted truncate">
					{truncatedMessage()}
				</a>
			</Show>
		</div>
	);
}

function CommitRow(props: { item: TimelineItem }) {
	const githubUsernames = useContext(GithubUsernamesContext);
	const payload = () => props.item.payload as { sha?: string; repo?: string };
	const displayRepo = () => {
		const repo = payload().repo;
		return repo ? stripOwnerPrefix(repo, githubUsernames) : undefined;
	};

	return (
		<div class="media-timeline-row">
			<div class="media-timeline-icon">
				<GitCommit size={16} />
			</div>
			<div class="stack stack-sm" style={{ gap: "0.25rem", flex: 1, "min-width": 0 }}>
				<div class="row row-between items-start" style={{ gap: "1rem" }}>
					<div class="row items-center min-w-0">
						<code class="text-xs text-faint font-mono shrink-0">{payload().sha?.slice(0, 7)}</code>
						<Show when={props.item.url} fallback={<span class="text-muted truncate">{props.item.title}</span>}>
							<a href={props.item.url} target="_blank" rel="noopener noreferrer" class="text-muted truncate">
								{props.item.title}
							</a>
						</Show>
					</div>
					<span class="text-xs text-faint shrink-0" style={{ "white-space": "nowrap" }}>
						{format.relative(props.item.timestamp)}
					</span>
				</div>
				<Show when={displayRepo()}>
					<span class="text-xs text-faint">{displayRepo()}</span>
				</Show>
			</div>
		</div>
	);
}

function RedditPostRow(props: { item: TimelineItem }) {
	const payload = () =>
		props.item.payload as {
			type: "post";
			content: string;
			subreddit?: string;
			like_count?: number;
			reply_count?: number;
			has_media?: boolean;
		};
	const score = () => payload().like_count ?? 0;
	const commentCount = () => payload().reply_count ?? 0;

	return (
		<div class="media-timeline-row">
			<div class="media-timeline-icon media-timeline-icon-reddit">
				<MessageSquareText size={16} />
			</div>
			<div class="stack stack-sm" style={{ gap: "0.25rem", flex: 1, "min-width": 0 }}>
				<span class="text-xs text-faint" style={{ "white-space": "nowrap" }}>
					{format.relative(props.item.timestamp)}
				</span>
				<div class="row items-start">
					<Show when={props.item.url} fallback={<span class="text-muted font-medium">{props.item.title}</span>}>
						<a href={props.item.url} target="_blank" rel="noopener noreferrer" class="text-muted font-medium">
							{props.item.title}
						</a>
					</Show>
				</div>
				<div class="row items-center text-xs text-faint">
					<Show when={payload().subreddit}>
						<span>r/{payload().subreddit}</span>
						<span>·</span>
					</Show>
					<span class="inline-flex items-center" style={{ gap: "0.25rem" }}>
						<ArrowBigUp size={16} />
						<span>{score()}</span>
					</span>
					<span>·</span>
					<span>
						{commentCount()} {commentCount() === 1 ? "comment" : "comments"}
					</span>
					<Show when={payload().has_media}>
						<span>·</span>
						<Badge variant="info">media</Badge>
					</Show>
				</div>
			</div>
		</div>
	);
}

function RedditCommentRow(props: { item: TimelineItem }) {
	const payload = () =>
		props.item.payload as {
			type: "comment";
			content: string;
			parent_title: string;
			parent_url: string;
			subreddit: string;
			score: number;
			is_op: boolean;
		};

	// Check if content is long enough to need collapsing (roughly 4 lines worth)
	const isLongContent = () => payload().content.length > 280 || payload().content.split("\n").length > 4;

	const [expanded, setExpanded] = createSignal(false);

	const CommentText = () => <span>{payload().content}</span>;

	const ExpandLink = () => (
		<div class="row row-sm items-center text-xs" style={{ gap: "0.375rem" }}>
			<button
				type="button"
				class="reddit-expand-label"
				onClick={() => setExpanded(!expanded())}
				style={{ "margin-top": "-0.15rem" }}
			>
				{expanded() ? "show less" : "show more"}
			</button>
			<Show when={props.item.url}>
				<span class="text-faint">·</span>
				<a href={props.item.url} target="_blank" rel="noopener noreferrer" class="reddit-expand-label">
					see comment
				</a>
			</Show>
		</div>
	);

	return (
		<div class="media-timeline-row">
			<div class="media-timeline-icon media-timeline-icon-reddit-comment">
				<Reply size={16} />
			</div>
			<div class="stack stack-sm" style={{ gap: "0.25rem", flex: 1, "min-width": 0 }}>
				<div class="row row-sm items-center text-xs" style={{ gap: "0.375rem" }}>
					<span class="text-faint shrink-0" style={{ "white-space": "nowrap" }}>
						{format.relative(props.item.timestamp)}
					</span>
					<Show when={payload().is_op}>
						<Badge variant="accent">OP</Badge>
					</Show>
				</div>
				<Show
					when={isLongContent()}
					fallback={
						<>
							<div class="reddit-comment-text">
								<CommentText />
							</div>
							<Show when={props.item.url}>
								<div class="row row-sm items-center text-xs" style={{ gap: "0.375rem" }}>
									<a href={props.item.url} target="_blank" rel="noopener noreferrer" class="reddit-expand-label">
										see comment
									</a>
								</div>
							</Show>
						</>
					}
				>
					<div class={`reddit-comment-text ${expanded() ? "" : "reddit-comment-clamped"}`}>
						<CommentText />
					</div>
					<ExpandLink />
				</Show>
				<div class="row items-center text-xs text-faint" style={{ "flex-wrap": "wrap" }}>
					<span>r/{payload().subreddit}</span>
					<span>·</span>
					<span class="inline-flex items-center" style={{ gap: "0.25rem" }}>
						<ArrowBigUp size={16} />
						<span>{payload().score}</span>
					</span>
					<span>·</span>
					<span>
						on{" "}
						<a
							href={payload().parent_url}
							target="_blank"
							rel="noopener noreferrer"
							class="text-faint truncate"
							style={{ "max-width": "250px" }}
						>
							"{payload().parent_title}"
						</a>
					</span>
				</div>
			</div>
		</div>
	);
}

function GenericRow(props: { item: TimelineItem }) {
	return (
		<div class="media-timeline-row">
			<div class="media-timeline-icon">
				<div class="media-timeline-dot" />
			</div>
			<div class="stack stack-sm" style={{ gap: "0.25rem", flex: 1, "min-width": 0 }}>
				<div class="row row-between items-start" style={{ gap: "1rem" }}>
					<div class="row items-center">
						<Badge>{props.item.type}</Badge>
						<Show when={props.item.url} fallback={<span>{props.item.title}</span>}>
							<a href={props.item.url} target="_blank" rel="noopener noreferrer">
								{props.item.title}
							</a>
						</Show>
					</div>
					<span class="text-xs text-faint shrink-0" style={{ "white-space": "nowrap" }}>
						{format.relative(props.item.timestamp)}
					</span>
				</div>
			</div>
		</div>
	);
}
