import { ListRow } from "@f0rbit/ui";
import CheckSquare from "lucide-solid/icons/check-square";
import GitCommit from "lucide-solid/icons/git-commit-horizontal";
import GitPullRequest from "lucide-solid/icons/git-pull-request";
import MessageSquare from "lucide-solid/icons/message-square";
import Play from "lucide-solid/icons/play";
import Reply from "lucide-solid/icons/reply";
import { For } from "solid-js";
import { Dynamic } from "solid-js/web";
import type { ContentTypeCount } from "@/utils/analytics";

type ContentTypeListProps = {
	types: ContentTypeCount[];
};

const typeIcons: Partial<Record<string, typeof GitCommit>> = {
	commit: GitCommit,
	commits: GitCommit,
	pull_request: GitPullRequest,
	post: MessageSquare,
	comment: Reply,
	video: Play,
	task: CheckSquare,
};

const typeLabels: Partial<Record<string, string>> = {
	commit: "commits",
	commits: "commits",
	pull_request: "pull requests",
	post: "posts",
	comment: "comments",
	video: "videos",
	task: "tasks",
};

export default function ContentTypeList(props: ContentTypeListProps) {
	return (
		<div class="media-list">
			<For each={props.types}>
				{(type) => (
					<ListRow
						leading={<Dynamic component={typeIcons[type.type] ?? MessageSquare} size={16} aria-hidden />}
						title={typeLabels[type.type] ?? type.type.replace("_", " ")}
						trailing={<span class="distribution-count">{type.count}</span>}
					/>
				)}
			</For>
		</div>
	);
}
