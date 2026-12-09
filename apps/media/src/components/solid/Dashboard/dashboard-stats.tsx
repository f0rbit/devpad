import { StatStrip } from "@f0rbit/ui";
import type { DashboardStats as Stats } from "@/utils/analytics";
import { format } from "@/utils/formatters";

type Props = {
	stats: Stats;
	/** The timeline walk stopped at its page cap, so the totals cover only the newest pages. */
	partial?: boolean;
};

export default function DashboardStats(props: Props) {
	return (
		<StatStrip
			label="activity totals"
			items={[
				{ value: props.stats.totalEntries, label: props.partial ? "entries (newest only)" : "total entries" },
				{ value: props.stats.activeDays, label: "active days" },
				{ value: props.stats.platforms.length, label: "platforms" },
				{ value: props.stats.lastActivity ? format.relative(props.stats.lastActivity) : "—", label: "last active" },
			]}
		/>
	);
}
