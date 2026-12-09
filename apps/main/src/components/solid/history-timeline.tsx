/**
 * @module solid/HistoryTimeline
 *
 * Action history (account, project and task views) on the library Timeline:
 * one item per action with a lucide icon per action type, the description as
 * the title, a relative time as `meta` (absolute time in the `title` attr) and
 * the action's detail line as the description. Paged with the library
 * Pagination; an empty history renders an inline empty state, never a bare
 * heading.
 */
import IslandBoundary from "@/components/solid/pipelines/island-boundary";
import type { HistoryAction } from "@devpad/schema";
import { Empty, Pagination, Section, Timeline, type TimelineItem } from "@f0rbit/ui";
import ArrowRight from "lucide-solid/icons/arrow-right";
import Bot from "lucide-solid/icons/bot";
import FileMinus2 from "lucide-solid/icons/file-minus-2";
import FilePen from "lucide-solid/icons/file-pen";
import FilePlus2 from "lucide-solid/icons/file-plus-2";
import Flag from "lucide-solid/icons/flag";
import FolderMinus from "lucide-solid/icons/folder-minus";
import FolderPen from "lucide-solid/icons/folder-pen";
import FolderPlus from "lucide-solid/icons/folder-plus";
import GitBranch from "lucide-solid/icons/git-branch";
import ListChecks from "lucide-solid/icons/list-checks";
import ListPlus from "lucide-solid/icons/list-plus";
import ListX from "lucide-solid/icons/list-x";
import Milestone from "lucide-solid/icons/milestone";
import ScanText from "lucide-solid/icons/scan-text";
import Signpost from "lucide-solid/icons/signpost";
import Tag from "lucide-solid/icons/tag";
import Tags from "lucide-solid/icons/tags";
import Target from "lucide-solid/icons/target";
import Trash2 from "lucide-solid/icons/trash-2";
import { type Component, createMemo, createSignal, type JSX, Show } from "solid-js";
import { format_date_time, formatRelativeTime } from "@/utils/time-utils";

type HistoryView = "project" | "task" | "account";

type HistoryTimelineProps = {
	actions: HistoryAction[];
	view: HistoryView;
	/** Section heading. Omitted, the timeline renders bare (the page or tab already names it). */
	title?: string;
};

const PAGE_SIZE = 10;

type IconComponent = Component<{ size?: number | string; "aria-hidden"?: boolean }>;

/**
 * One icon per action type. Exhaustive on purpose: a new `ActionType` in the
 * schema fails typecheck here until it gets an icon.
 */
const ACTION_ICON: Record<HistoryAction["type"], IconComponent> = {
	SCAN: ScanText,
	CREATE_PROJECT: FolderPlus,
	UPDATE_PROJECT: FolderPen,
	DELETE_PROJECT: FolderMinus,
	CREATE_TASK: FilePlus2,
	UPDATE_TASK: FilePen,
	DELETE_TASK: FileMinus2,
	CREATE_TAG: Tag,
	UPDATE_TAG: Tags,
	DELETE_TAG: Trash2,
	CREATE_GOAL: Target,
	UPDATE_GOAL: Target,
	DELETE_GOAL: Trash2,
	CREATE_MILESTONE: Milestone,
	UPDATE_MILESTONE: Flag,
	DELETE_MILESTONE: Trash2,
	CREATE_CHECKLIST: ListPlus,
	UPDATE_CHECKLIST: ListChecks,
	DELETE_CHECKLIST: ListX,
	ADVANCE_STAGE: Signpost,
};

/** Action timestamps are stored as UTC without a zone ("2026-12-07 20:43:00"); read them as UTC. */
const parse_utc = (raw: string): Date => {
	const iso = raw.includes("T") ? raw : raw.replace(" ", "T");
	return new Date(/(Z|[+-]\d{2}:?\d{2})$/.test(iso) ? iso : `${iso}Z`);
};

const when = (action: HistoryAction): JSX.Element => {
	if (!action.created_at) return undefined;
	const at = parse_utc(action.created_at);
	if (Number.isNaN(at.getTime())) return undefined;
	return <time title={format_date_time(at)}>{formatRelativeTime(at)}</time>;
};

/** The detail line under an action, or nothing when the description already says it all. */
const detail = (action: HistoryAction, view: HistoryView): JSX.Element => {
	const data = action.data;
	switch (action.type) {
		case "SCAN": {
			const message = data?.message ?? "";
			const status = data?.status ?? "";
			if (!message && !status) return undefined;
			return (
				<span class="row row-sm history-detail">
					<GitBranch size={14} aria-hidden />
					<span>{message}</span>
					<Show when={status}>
						<ArrowRight size={14} aria-hidden />
						<span>{status.toLowerCase()}</span>
					</Show>
				</span>
			);
		}
		case "CREATE_TASK":
		case "UPDATE_TASK":
		case "DELETE_TASK":
			return view === "task" || !data?.title ? undefined : <span class="history-detail">{data.title}</span>;
		case "CREATE_PROJECT":
		case "UPDATE_PROJECT":
		case "DELETE_PROJECT":
			return data?.name && data.href ? (
				<a class="history-detail" href={`/project/${data.href}`}>
					{data.name}
				</a>
			) : undefined;
		case "ADVANCE_STAGE":
			return data?.from && data.to ? (
				<span class="row row-sm history-detail">
					<span>{data.from}</span>
					<ArrowRight size={14} aria-hidden />
					<span>{data.to}</span>
				</span>
			) : undefined;
		case "CREATE_TAG":
		case "UPDATE_TAG":
		case "DELETE_TAG":
		case "CREATE_GOAL":
		case "UPDATE_GOAL":
		case "DELETE_GOAL":
		case "CREATE_MILESTONE":
		case "UPDATE_MILESTONE":
		case "DELETE_MILESTONE":
		case "CREATE_CHECKLIST":
		case "UPDATE_CHECKLIST":
		case "DELETE_CHECKLIST":
			return undefined;
	}
};

/**
 * Stored descriptions are sentence case ("Created task"); timeline titles are
 * lowercase chrome. Only a plain capitalised first word is lowered, so a
 * proper noun such as "GitHub" keeps its casing.
 */
const chrome_case = (description: string): string => {
	const first = description.split(" ", 1)[0] ?? "";
	return /^[A-Z][a-z]*$/.test(first) ? description.charAt(0).toLowerCase() + description.slice(1) : description;
};

const to_item = (action: HistoryAction, view: HistoryView): TimelineItem => {
	const Icon = ACTION_ICON[action.type];
	return {
		id: action.id,
		icon: <Icon size={14} aria-hidden />,
		title:
			action.channel === "api" ? (
				<span class="row row-sm">
					<span>{chrome_case(action.description)}</span>
					<span class="ai-provenance" title="AI action">
						<Bot size={14} aria-hidden />
					</span>
				</span>
			) : (
				chrome_case(action.description)
			),
		meta: when(action),
		description: detail(action, view),
	};
};

export default function HistoryTimeline(props: HistoryTimelineProps) {
	return (
		<IslandBoundary component="HistoryTimeline">
			<HistoryTimelineContent {...props} />
		</IslandBoundary>
	);
}

function HistoryTimelineContent(props: HistoryTimelineProps) {
	const [page, setPage] = createSignal(1);
	const page_count = () => Math.max(1, Math.ceil(props.actions.length / PAGE_SIZE));
	// Timeline reads `items` more than once; build each page's JSX once per change.
	const items = createMemo(() =>
		props.actions.slice((page() - 1) * PAGE_SIZE, page() * PAGE_SIZE).map((action) => to_item(action, props.view)),
	);

	const body = (
		<Show
			when={props.actions.length > 0}
			fallback={
				<Empty
					size="sm"
					description="Nothing yet. Actions you take on projects and tasks appear here."
					data-testid="history-empty"
				/>
			}
		>
			<div class="stack" data-testid="history-timeline">
				<Timeline items={items()} />
				<Show when={page_count() > 1}>
					<Pagination page={page()} pageCount={page_count()} onPageChange={setPage} label="history pages" />
				</Show>
			</div>
		</Show>
	);

	return (
		<Show when={props.title} fallback={body}>
			{(title) => {
				const heading = <span class="page-section-title">{title()}</span>;
				return <Section title={heading}>{body}</Section>;
			}}
		</Show>
	);
}
