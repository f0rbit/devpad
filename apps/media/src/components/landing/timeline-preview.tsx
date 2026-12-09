import IslandBoundary from "@/lib/island-boundary";
import ArrowBigUp from "lucide-solid/icons/arrow-big-up";
import GitCommit from "lucide-solid/icons/git-commit-horizontal";
import MessageSquareText from "lucide-solid/icons/message-square-text";
import { For, Match, Switch } from "solid-js";
import PlatformIcon from "../solid/platform-icon";

type MockCommit = {
	sha: string;
	message: string;
};

type MockTimelineItem = {
	type: "commit_group" | "reddit_post" | "tweet" | "bluesky_post";
	platform: "github" | "reddit" | "twitter" | "bluesky";
	timestamp: string;
	title?: string;
	repo?: string;
	branch?: string;
	commits?: MockCommit[];
	subreddit?: string;
	score?: number;
	comments?: number;
	content?: string;
};

const mockData: MockTimelineItem[] = [
	{
		type: "commit_group",
		platform: "github",
		timestamp: "2 hours ago",
		repo: "media-timeline",
		branch: "main",
		commits: [
			{ sha: "a1b2c3d", message: "feat: add timeline preview component" },
			{ sha: "e4f5g6h", message: "style: update landing page gradients" },
			{ sha: "i7j8k9l", message: "fix: resolve hydration mismatch" },
		],
	},
	{
		type: "reddit_post",
		platform: "reddit",
		timestamp: "5 hours ago",
		title: "Show r/programming: I built a tool to aggregate all my dev activity",
		subreddit: "programming",
		score: 247,
		comments: 42,
	},
	{
		type: "tweet",
		platform: "twitter",
		timestamp: "1 day ago",
		content: "Shipping a new feature today. Sometimes the best code is the code you delete.",
	},
	{
		type: "bluesky_post",
		platform: "bluesky",
		timestamp: "2 days ago",
		content: "Just discovered you can self-host your entire digital presence. The future is decentralized.",
	},
];

function CommitGroupRow(props: { item: MockTimelineItem }) {
	return (
		<div class="media-timeline-row">
			<div class="media-timeline-icon">
				<GitCommit size={16} />
			</div>
			<div class="stack media-timeline-body">
				<span class="text-xs text-faint shrink-0 media-timeline-time">{props.item.timestamp}</span>
				<div class="row row-between items-start media-timeline-head">
					<span class="inline-flex items-baseline">
						<span class="text-muted font-medium">{props.item.repo}</span>
						<span class="text-faint font-medium">{`:${props.item.branch ?? ""}`}</span>
					</span>
				</div>
				<div class="media-timeline-nested-list">
					<For each={props.item.commits}>
						{(commit) => (
							<div class="row items-baseline media-timeline-commit">
								<code class="text-xs text-faint font-mono shrink-0">{commit.sha}</code>
								<span class="text-muted truncate">{commit.message}</span>
							</div>
						)}
					</For>
				</div>
			</div>
		</div>
	);
}

function RedditPostRow(props: { item: MockTimelineItem }) {
	return (
		<div class="media-timeline-row">
			<div class="media-timeline-icon media-timeline-icon-reddit">
				<MessageSquareText size={16} />
			</div>
			<div class="stack media-timeline-body">
				<span class="text-xs text-faint media-timeline-time">{props.item.timestamp}</span>
				<div class="row items-start">
					<span class="text-muted font-medium">{props.item.title}</span>
				</div>
				<div class="row items-center text-xs text-faint">
					<span>r/{props.item.subreddit}</span>
					<span>·</span>
					<span class="inline-flex items-center media-timeline-score">
						<ArrowBigUp size={12} />
						<span>{props.item.score}</span>
					</span>
					<span>·</span>
					<span>{props.item.comments} comments</span>
				</div>
			</div>
		</div>
	);
}

function TweetRow(props: { item: MockTimelineItem }) {
	return (
		<div class="media-timeline-row">
			<div class="media-timeline-icon media-timeline-icon-fg">
				<PlatformIcon platform="twitter" size={16} />
			</div>
			<div class="stack media-timeline-body">
				<span class="text-xs text-faint media-timeline-time">{props.item.timestamp}</span>
				<span class="text-muted">{props.item.content}</span>
			</div>
		</div>
	);
}

function BlueskyPostRow(props: { item: MockTimelineItem }) {
	return (
		<div class="media-timeline-row">
			<div class="media-timeline-icon media-timeline-icon-bluesky">
				<PlatformIcon platform="bluesky" size={16} />
			</div>
			<div class="stack media-timeline-body">
				<span class="text-xs text-faint media-timeline-time">{props.item.timestamp}</span>
				<span class="text-muted">{props.item.content}</span>
			</div>
		</div>
	);
}

export default function TimelinePreview() {
	return (
		<IslandBoundary component="TimelinePreview">
			<TimelinePreviewContent />
		</IslandBoundary>
	);
}

function TimelinePreviewContent() {
	return (
		<div class="media-timeline-flat">
			<For each={mockData}>
				{(item) => (
					<Switch>
						<Match when={item.type === "commit_group"}>
							<CommitGroupRow item={item} />
						</Match>
						<Match when={item.type === "reddit_post"}>
							<RedditPostRow item={item} />
						</Match>
						<Match when={item.type === "tweet"}>
							<TweetRow item={item} />
						</Match>
						<Match when={item.type === "bluesky_post"}>
							<BlueskyPostRow item={item} />
						</Match>
					</Switch>
				)}
			</For>
		</div>
	);
}
