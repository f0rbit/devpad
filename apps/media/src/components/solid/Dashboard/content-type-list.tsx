import { ListRow } from "@f0rbit/ui";
import { For } from "solid-js";
import type { ProfileStats, TimelineType } from "@/utils/types";
import { TypeIcon } from "../entry-icon";

type ContentTypeListProps = {
	types: ProfileStats["data"]["content_types"];
};

const typeLabels: Record<TimelineType, string> = {
	commit: "commits",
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
						leading={<TypeIcon type={type.type} size={16} />}
						title={typeLabels[type.type]}
						trailing={<span class="distribution-count">{type.count}</span>}
					/>
				)}
			</For>
		</div>
	);
}
