import IslandBoundary from "@/lib/island-boundary";
import { Badge, Empty } from "@f0rbit/ui";
import ArrowBigUp from "lucide-solid/icons/arrow-big-up";
import ChevronDown from "lucide-solid/icons/chevron-down";
import ChevronRight from "lucide-solid/icons/chevron-right";
import GitCommit from "lucide-solid/icons/git-commit-horizontal";
import GitPullRequest from "lucide-solid/icons/git-pull-request";
import MessageSquareText from "lucide-solid/icons/message-square-text";
import Reply from "lucide-solid/icons/reply";
import { createContext, createResource, createSignal, For, Match, Show, Switch, useContext } from "solid-js";
import { isServer } from "solid-js/web";
import { getClient } from "@/utils/client";
import { format } from "@/utils/formatters";
import type { CommitGroup, PRCommit, PullRequestPayload, TimelineGroup, TimelineItem } from "@/utils/types";
import { ResourceState } from "./resource-state";

const GithubUsernamesContext = createContext<string[]>([]);

const stripOwnerPrefix = (repo: string, usernames: string[]): string => {
	const [owner, name] = repo.split("/");
	if (!owner || !name) return repo;
	if (usernames.some((u) => u.toLowerCase() === owner.toLowerCase())) return name;
	return repo;
};

type TimelineData = {
	groups: TimelineGroup[];
	githubUsernames: string[];
};

type TimelineListProps = {
	profileSlug?: string | null;
	initialGroups?: TimelineGroup[];
};

export default function TimelineList(props: TimelineListProps) {
	return (
		<IslandBoundary component="TimelineList">
			<TimelineListContent {...props} />
		</IslandBoundary>
	);
}

function TimelineListContent(props: TimelineListProps) {
	const [fetchTrigger] = createSignal(0);

	// Check if SSR provided data (even if empty array - that's valid SSR data)
	const hasSSRData = props.initialGroups !== undefined;

	const [data] = createResource(
		() => {
			const trigger = fetchTrigger();
			const slug = props.profileSlug;

			// Skip initial fetch if we have SSR data (even empty array means SSR succeeded)
			if (trigger === 0 && hasSSRData) {
				return null;
			}

			return slug;
		},
		async (slug): Promise<TimelineData | null> => {
			if (isServer) return null;
			if (!slug) return null;
			const result = await getClient().media.profiles.timeline(slug);
			if (!result.ok) throw new Error(result.error.message);
			return {
				groups: result.value.groups,
				githubUsernames: [],
			};
		},
		{
			initialValue: hasSSRData ? { groups: props.initialGroups ?? [], githubUsernames: [] } : undefined,
		},
	);

	const profileSlug = () => props.profileSlug;

	return (
		<Show when={profileSlug()} fallback={<NoProfileSelected />}>
			<div class="timeline">
				<ResourceState resource={data} loadingMessage="Loading timeline..." errorPrefix="Failed to load timeline">
					{(response) => (
						<GithubUsernamesContext.Provider value={response.githubUsernames}>
							<TimelineGroups groups={response.groups} />
						</GithubUsernamesContext.Provider>
					)}
				</ResourceState>
			</div>
		</Show>
	);
}

function NoProfileSelected() {
	return (
		<div class="timeline">
			<Empty title="No profile selected" description="Please select a profile to view your timeline.">
				<a href="/connections">Go to Connections</a>
			</Empty>
		</div>
	);
}

type TimelineGroupsProps = {
	groups: TimelineGroup[];
};

function TimelineGroups(props: TimelineGroupsProps) {
	// Flatten all items from all groups into a single sorted list
	const allItems = () => {
		const items: (TimelineItem | CommitGroup)[] = [];
		for (const group of props.groups) {
			items.push(...group.items);
		}
		// Sort by timestamp descending
		return items.toSorted((a, b) => {
			const timeA = a.type === "commit_group" ? (a.commits[0]?.timestamp ?? a.date) : a.timestamp;
			const timeB = b.type === "commit_group" ? (b.commits[0]?.timestamp ?? b.date) : b.timestamp;
			return new Date(timeB).getTime() - new Date(timeA).getTime();
		});
	};

	return (
		<Show when={allItems().length > 0} fallback={<EmptyTimeline />}>
			<div class="timeline-flat">
				<For each={allItems()}>{(item) => <TimelineEntry item={item} />}</For>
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
			<a href="/connections" class="btn">
				Connect Platforms
			</a>
			<p class="text-sm muted" style={{ "margin-top": "1rem" }}>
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
		<div class="timeline-row">
			<div class="timeline-icon">
				<GitCommit size={16} />
			</div>
			<div class="stack stack-sm" style={{ gap: "0.25rem", flex: 1, "min-width": 0 }}>
				<span class="text-xs muted shrink-0" style={{ "white-space": "nowrap" }}>
					{format.relative(firstCommit().timestamp)}
				</span>
				<div class="row row-between items-start" style={{ gap: "1rem" }}>
					<span class="inline-flex items-baseline">
						<span class="text-muted font-medium">{displayRepo()}</span>
						<Show when={props.group.branch}>
							<span class="muted font-medium">{`:${props.group.branch}`}</span>
						</Show>
					</span>
				</div>
				<Show
					when={shouldCollapse()}
					fallback={
						<div class="timeline-nested-list">
							<For each={props.group.commits}>{(commit) => <NestedCommitRow commit={commit} />}</For>
						</div>
					}
				>
					<button
						class="inline-flex text-xs muted"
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
						<div class="timeline-nested-list">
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
			<code class="text-xs muted font-mono shrink-0">{payload().sha?.slice(0, 7)}</code>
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
				return "timeline-state-merged";
			case "open":
				return "timeline-state-open";
			case "closed":
				return "timeline-state-closed";
			default:
				return "";
		}
	};

	return (
		<div class="timeline-row">
			<div class="timeline-icon timeline-icon-pr">
				<GitPullRequest size={16} />
			</div>
			<div class="stack stack-sm" style={{ gap: "0.25rem", flex: 1, "min-width": 0 }}>
				<div class="row row-sm items-center text-xs" style={{ gap: "0.375rem" }}>
					<span class="muted shrink-0" style={{ "white-space": "nowrap" }}>
						{format.relative(props.item.timestamp)}
					</span>
					<span class="muted">·</span>
					<span class={`timeline-state ${stateClass()}`}>{payload().state}</span>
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
				<div class="row items-baseline text-xs muted">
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
							<div class="timeline-nested-list">
								<For each={commits()}>{(commit) => <PRCommitRow commit={commit} />}</For>
							</div>
						}
					>
						<button
							class="inline-flex text-xs muted"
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
							<div class="timeline-nested-list">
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
			<code class="text-xs muted font-mono shrink-0">{props.commit.sha.slice(0, 7)}</code>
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
		<div class="timeline-row">
			<div class="timeline-icon">
				<GitCommit size={16} />
			</div>
			<div class="stack stack-sm" style={{ gap: "0.25rem", flex: 1, "min-width": 0 }}>
				<div class="row row-between items-start" style={{ gap: "1rem" }}>
					<div class="row items-center min-w-0">
						<code class="text-xs muted font-mono shrink-0">{payload().sha?.slice(0, 7)}</code>
						<Show when={props.item.url} fallback={<span class="text-muted truncate">{props.item.title}</span>}>
							<a href={props.item.url} target="_blank" rel="noopener noreferrer" class="text-muted truncate">
								{props.item.title}
							</a>
						</Show>
					</div>
					<span class="text-xs muted shrink-0" style={{ "white-space": "nowrap" }}>
						{format.relative(props.item.timestamp)}
					</span>
				</div>
				<Show when={displayRepo()}>
					<span class="text-xs muted">{displayRepo()}</span>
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
		<div class="timeline-row">
			<div class="timeline-icon timeline-icon-reddit">
				<MessageSquareText size={16} />
			</div>
			<div class="stack stack-sm" style={{ gap: "0.25rem", flex: 1, "min-width": 0 }}>
				<span class="text-xs muted" style={{ "white-space": "nowrap" }}>
					{format.relative(props.item.timestamp)}
				</span>
				<div class="row items-start">
					<Show when={props.item.url} fallback={<span class="text-muted font-medium">{props.item.title}</span>}>
						<a href={props.item.url} target="_blank" rel="noopener noreferrer" class="text-muted font-medium">
							{props.item.title}
						</a>
					</Show>
				</div>
				<div class="row items-center text-xs muted">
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
				<span class="muted">·</span>
				<a href={props.item.url} target="_blank" rel="noopener noreferrer" class="reddit-expand-label">
					see comment
				</a>
			</Show>
		</div>
	);

	return (
		<div class="timeline-row">
			<div class="timeline-icon timeline-icon-reddit-comment">
				<Reply size={16} />
			</div>
			<div class="stack stack-sm" style={{ gap: "0.25rem", flex: 1, "min-width": 0 }}>
				<div class="row row-sm items-center text-xs" style={{ gap: "0.375rem" }}>
					<span class="muted shrink-0" style={{ "white-space": "nowrap" }}>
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
				<div class="row items-center text-xs muted" style={{ "flex-wrap": "wrap" }}>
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
							class="muted truncate"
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
		<div class="timeline-row">
			<div class="timeline-icon">
				<div class="timeline-dot" />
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
					<span class="text-xs muted shrink-0" style={{ "white-space": "nowrap" }}>
						{format.relative(props.item.timestamp)}
					</span>
				</div>
			</div>
		</div>
	);
}
