import { StatStrip } from "@f0rbit/ui";
import type { Kpi } from "./pulse-model";

/** A joined strip of Stats, each with an optional delta toned by direction (`--{tone}-fg`). */
export default function PulseKpis(props: { kpis: Kpi[]; label: string }) {
	const items = () =>
		props.kpis.map((kpi) => ({
			value: kpi.value,
			label: kpi.label,
			"data-kpi": kpi.id,
			delta: kpi.delta ? { value: kpi.delta.text, tone: kpi.delta.tone } : undefined,
		}));
	// One row at full width: 6 on the overview, 3 on requests (no empty trailing cells).
	return <StatStrip label={props.label} columns={props.kpis.length} data-testid="pulse-kpis" items={items()} />;
}
