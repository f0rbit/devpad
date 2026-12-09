import { Timeline } from "@f0rbit/ui";
import type { CommitGroup, TimelineItem } from "@/utils/types";
import { summary_item } from "../timeline-list";

type RecentActivityProps = {
	items: (TimelineItem | CommitGroup)[];
};

export default function RecentActivity(props: RecentActivityProps) {
	return <Timeline items={props.items.map(summary_item)} />;
}
