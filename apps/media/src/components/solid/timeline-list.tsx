import IslandBoundary from "@/lib/island-boundary";
import { ErrorDisplay, ResourceState, StatusBadge } from "@devpad/core/ui";
import { Badge, Button, Clamp, Empty, Timeline, type TimelineItem as EventItem } from "@f0rbit/ui";
import ArrowBigUp from "lucide-solid/icons/arrow-big-up";
import Circle from "lucide-solid/icons/circle";
import GitCommit from "lucide-solid/icons/git-commit-horizontal";
import GitPullRequest from "lucide-solid/icons/git-pull-request";
import MessageSquareText from "lucide-solid/icons/message-square-text";
import Reply from "lucide-solid/icons/reply";
import { createResource, createSignal, For, type JSX, Show } from "solid-js";
import { isServer } from "solid-js/web";
import { run_task } from "@/lib/run-task";
import { getClient } from "@/utils/client";
import { format } from "@/utils/formatters";
import PlatformIcon from "./platform-icon";
import type { CommitGroup, ProfileTimelineResponse, TimelineGroup, TimelineItem } from "@/utils/types";

/** One fetched slice of the profile timeline: whole date groups plus the cursor for the next (older) slice. */
export type TimelinePage = {
	groups: TimelineGroup[];
	next_before: string | null;
};

export const page_of = (response: ProfileTimelineResponse): TimelinePage => ({
	groups: response.data.groups,
	next_before: response.meta.has_more ? response.meta.next_before : null,
});

/** Nested commit lists longer than this start collapsed behind their disclosure. */
const OPEN_LIMIT = 8;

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

	return (
		<Show when={props.profileSlug} fallback={<NoProfileSelected />}>
			<ResourceState resource={data} loadingMessage="loading timeline…" errorPrefix="couldn't load the timeline">
				{(first) => (
					<div class="stack stack-lg">
						<TimelineGroups groups={[...first.groups, ...older().flatMap((page) => page.groups)]} />
						<Show when={moreError()}>
							{(message) => <ErrorDisplay message={message()} prefix="couldn't load older activity" />}
						</Show>
						<Show when={nextBefore()}>
							<div class="row media-center">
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
									load older activity
								</Button>
							</div>
						</Show>
					</div>
				)}
			</ResourceState>
		</Show>
	);
}

function NoProfileSelected() {
	return (
		<Empty title="no profile selected" description="Pick a profile to see what it publishes.">
			<a href="/connections" class="btn btn-secondary btn-sm">
				go to connections
			</a>
		</Empty>
	);
}

function EmptyTimeline() {
	return (
		<Empty
			title="no activity yet"
			description="Connect a platform and include a repository; data syncs automatically every few minutes."
		>
			<a href="/connections" class="btn btn-primary btn-sm">
				connect platforms
			</a>
		</Empty>
	);
}

const entry_time = (entry: TimelineItem | CommitGroup): number =>
	new Date(entry.type === "commit_group" ? (entry.commits[0]?.timestamp ?? entry.date) : entry.timestamp).getTime();

const newest_first = (items: (TimelineItem | CommitGroup)[]): (TimelineItem | CommitGroup)[] =>
	items.toSorted((a, b) => entry_time(b) - entry_time(a));

const DAY_MS = 24 * 60 * 60 * 1000;

/** `YYYY-MM-DD` → "today" / "yesterday" / "monday", with the short date beside it. */
const day_heading = (date: string, now: Date): { title: string; date: string } => {
	const [year, month, day] = date.split("-").map(Number);
	const at = new Date(year, month - 1, day);
	if (Number.isNaN(at.getTime())) return { title: date, date: "" };
	const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
	const days = Math.round((midnight - at.getTime()) / DAY_MS);
	const short = at
		.toLocaleDateString("en-GB", {
			day: "numeric",
			month: "short",
			year: at.getFullYear() === now.getFullYear() ? undefined : "numeric",
		})
		.toLowerCase();
	if (days === 0) return { title: "today", date: short };
	if (days === 1) return { title: "yesterday", date: short };
	if (days > 1 && days < 7)
		return { title: at.toLocaleDateString("en-GB", { weekday: "long" }).toLowerCase(), date: short };
	return { title: short, date: "" };
};

function TimelineGroups(props: { groups: TimelineGroup[] }) {
	const hasItems = () => props.groups.some((group) => group.items.length > 0);
	const now = new Date();

	return (
		<Show when={hasItems()} fallback={<EmptyTimeline />}>
			<div class="media-timeline">
				<For each={props.groups}>
					{(group) => {
						const heading = day_heading(group.date, now);
						return (
							<section data-testid="media-timeline-group" data-date={group.date} class="media-timeline-day">
								<h2 class="media-timeline-day-title">
									{heading.title}
									<Show when={heading.date}>
										<span class="media-timeline-day-date">{heading.date}</span>
									</Show>
								</h2>
								<Timeline items={newest_first(group.items).map(event_item)} />
							</section>
						);
					}}
				</For>
			</div>
		</Show>
	);
}

const WEEK_MS = 7 * DAY_MS;

const when = (timestamp: string): JSX.Element => <time datetime={timestamp}>{format.relative(timestamp)}</time>;

/** Inside a day group the date is already the heading: older entries show their time of day instead. */
const at = (timestamp: string): JSX.Element => {
	const age = Date.now() - new Date(timestamp).getTime();
	const label = age < WEEK_MS ? format.relative(timestamp) : format.time(timestamp).toLowerCase();
	return <time datetime={timestamp}>{label}</time>;
};

const external = (href: string, label: JSX.Element, extra = ""): JSX.Element => (
	<a
		href={href}
		target="_blank"
		rel="noopener noreferrer"
		class={["media-timeline-link", extra].filter(Boolean).join(" ")}
	>
		{label}
	</a>
);

const first_line = (message: string): string => {
	const line = message.split("\n")[0] ?? "";
	return line.length > 72 ? `${line.slice(0, 69)}...` : line;
};

function NestedCommits(props: { commits: { sha: string; message: string; url: string }[] }) {
	return (
		<ul class="media-timeline-commits">
			<For each={props.commits}>
				{(commit) => (
					<li>
						<code class="font-mono text-xs text-faint">{commit.sha.slice(0, 7)}</code>
						{external(commit.url, first_line(commit.message), "truncate")}
					</li>
				)}
			</For>
		</ul>
	);
}

const commit_sha = (item: TimelineItem): string => (item.payload.type === "commit" ? item.payload.sha : "");

/** One timeline entry → one library Timeline item (icon, title, meta, description, nested children). */
const event_item = (entry: TimelineItem | CommitGroup): EventItem => {
	if (entry.type === "commit_group") {
		const latest = entry.commits[0]?.timestamp ?? entry.date;
		return {
			id: `${entry.repo}:${entry.branch}:${latest}`,
			icon: <GitCommit aria-hidden />,
			title: (
				<span>
					{entry.repo}
					<span class="text-faint">:{entry.branch}</span>
				</span>
			),
			meta: at(latest),
			description: entry.commits.length > OPEN_LIMIT ? `${String(entry.commits.length)} commits` : undefined,
			children: (
				<NestedCommits
					commits={entry.commits.map((commit) => ({ sha: commit_sha(commit), message: commit.title, url: commit.url }))}
				/>
			),
			defaultExpanded: entry.commits.length <= OPEN_LIMIT,
		};
	}

	const payload = entry.payload;

	if (payload.type === "pull_request") {
		const commits = payload.commits;
		return {
			id: entry.id,
			icon: <GitPullRequest aria-hidden />,
			title: (
				<span class="media-timeline-title">
					<span>{entry.title}</span>
					<StatusBadge kind="pr" value={payload.state} size="sm" />
				</span>
			),
			meta: at(entry.timestamp),
			description: (
				<span class="media-timeline-detail">
					{external(entry.url, `${payload.repo} #${String(payload.number)}`)}
					<span class="font-mono">
						{payload.head_ref} → {payload.base_ref}
					</span>
				</span>
			),
			children: commits.length > 0 ? <NestedCommits commits={commits} /> : undefined,
			defaultExpanded: commits.length <= OPEN_LIMIT,
		};
	}

	if (payload.type === "commit") {
		return {
			id: entry.id,
			icon: <GitCommit aria-hidden />,
			title: external(entry.url, entry.title),
			meta: at(entry.timestamp),
			description: (
				<span class="media-timeline-detail">
					<code class="font-mono text-xs">{payload.sha.slice(0, 7)}</code>
					<span>{payload.repo}</span>
				</span>
			),
		};
	}

	if (payload.type === "comment") {
		return {
			id: entry.id,
			icon: <Reply class="media-icon-reddit" aria-hidden />,
			title: <span>comment on {external(payload.parent_url, `“${payload.parent_title}”`)}</span>,
			meta: at(entry.timestamp),
			description: (
				<div class="stack stack-sm">
					<Clamp lines={4} showMoreText="show more" showLessText="show less">
						<p class="media-timeline-quote">{payload.content}</p>
					</Clamp>
					<span class="media-timeline-detail">
						<span>r/{payload.subreddit}</span>
						<span class="row row-sm">
							<ArrowBigUp size={14} aria-hidden />
							{payload.score}
						</span>
						<Show when={payload.is_op}>
							<Badge variant="accent" size="sm">
								op
							</Badge>
						</Show>
						{external(entry.url, "see comment")}
					</span>
				</div>
			),
		};
	}

	if (payload.type === "post" && entry.platform === "reddit") {
		return {
			id: entry.id,
			icon: <MessageSquareText class="media-icon-reddit" aria-hidden />,
			title: external(entry.url, entry.title),
			meta: at(entry.timestamp),
			description: (
				<span class="media-timeline-detail">
					<Show when={payload.subreddit}>{(subreddit) => <span>r/{subreddit()}</span>}</Show>
					<span class="row row-sm">
						<ArrowBigUp size={14} aria-hidden />
						{payload.like_count}
					</span>
					<span>
						{payload.reply_count} {payload.reply_count === 1 ? "comment" : "comments"}
					</span>
					<Show when={payload.has_media}>
						<Badge variant="info" size="sm">
							media
						</Badge>
					</Show>
				</span>
			),
		};
	}

	return {
		id: entry.id,
		icon: <Circle aria-hidden />,
		title: external(entry.url, entry.title),
		meta: at(entry.timestamp),
		description: <Badge size="sm">{entry.type.replace("_", " ")}</Badge>,
	};
};

const summary_title = (entry: TimelineItem | CommitGroup): string =>
	entry.type === "commit_group"
		? `${String(entry.commits.length)} ${entry.commits.length === 1 ? "commit" : "commits"} to ${entry.repo}`
		: entry.title;

const summary_time = (entry: TimelineItem | CommitGroup): string =>
	entry.type === "commit_group" ? (entry.commits[0]?.timestamp ?? entry.date) : entry.timestamp;

/** A one-line entry for the dashboard's lists: platform icon, title, relative time. */
export const summary_item = (entry: TimelineItem | CommitGroup, index: number): EventItem => {
	const platform = entry.type === "commit_group" ? "github" : entry.platform;
	return {
		id: `${String(index)}:${summary_time(entry)}`,
		icon: (
			<span class={`media-platform-tint platform-${platform}`}>
				<PlatformIcon platform={platform} size={12} />
			</span>
		),
		title: <span class="truncate">{summary_title(entry)}</span>,
		meta: when(summary_time(entry)),
	};
};
