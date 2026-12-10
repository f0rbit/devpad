import CheckSquare from "lucide-solid/icons/check-square";
import Circle from "lucide-solid/icons/circle";
import GitCommit from "lucide-solid/icons/git-commit-horizontal";
import GitPullRequest from "lucide-solid/icons/git-pull-request";
import MessageSquareText from "lucide-solid/icons/message-square-text";
import Play from "lucide-solid/icons/play";
import Reply from "lucide-solid/icons/reply";
import { Dynamic } from "solid-js/web";
import type { CommitGroup, Platform, TimelineItem, TimelineType } from "@/utils/types";

type EntryKind = TimelineType | "commit_group";

/** One icon per kind of entry — the timeline, the dashboard's lists and its content types all read this. */
const ENTRY_ICONS = {
	commit: GitCommit,
	commit_group: GitCommit,
	pull_request: GitPullRequest,
	post: MessageSquareText,
	comment: Reply,
	video: Play,
	task: CheckSquare,
} satisfies Record<EntryKind, typeof GitCommit>;

const icon_for: Partial<Record<string, typeof GitCommit>> = ENTRY_ICONS;

const platform_of = (entry: TimelineItem | CommitGroup): Platform =>
	entry.type === "commit_group" ? "github" : entry.platform;

type TypeIconProps = { type: string; platform?: Platform; size?: number };

/** A content type's icon; Reddit entries carry the brand tint, as on the timeline. */
export function TypeIcon(props: TypeIconProps) {
	const icon = () => icon_for[props.type] ?? Circle;
	return (
		<Dynamic
			component={icon()}
			size={props.size}
			class={props.platform === "reddit" ? "media-icon-reddit" : undefined}
			aria-hidden
		/>
	);
}

export function EntryIcon(props: { entry: TimelineItem | CommitGroup; size?: number }) {
	return <TypeIcon type={props.entry.type} platform={platform_of(props.entry)} size={props.size} />;
}
