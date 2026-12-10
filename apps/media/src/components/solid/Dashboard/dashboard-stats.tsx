import { StatStrip } from "@f0rbit/ui";
import { format } from "@/utils/formatters";
import type { ProfileStats } from "@/utils/types";

type Props = {
	stats: ProfileStats["data"];
};

export default function DashboardStats(props: Props) {
	return (
		<StatStrip
			label="activity totals"
			items={[
				{ value: props.stats.total_entries, label: "total entries" },
				{ value: props.stats.active_days, label: "active days" },
				{ value: props.stats.platforms.length, label: "platforms" },
				{ value: props.stats.last_activity ? format.relative(props.stats.last_activity) : "—", label: "last active" },
			]}
		/>
	);
}
