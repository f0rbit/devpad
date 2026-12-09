import { Stat } from "@f0rbit/ui";
import { For, Show } from "solid-js";
import type { Kpi } from "./pulse-model";

/** A joined strip of Stats, each with an optional delta toned by direction (`--{tone}-fg`). */
export default function PulseKpis(props: { kpis: Kpi[]; label: string }) {
	return (
		<div class="stat-strip" role="group" aria-label={props.label} data-testid="pulse-kpis">
			<For each={props.kpis}>
				{(kpi) => (
					<div class="stat-strip-cell" data-kpi={kpi.id}>
						<Stat class="stat-strip-stat" value={kpi.value} label={kpi.label} />
						<Show when={kpi.delta}>
							{(delta) => (
								<span class="stat-strip-delta" data-tone={delta().tone}>
									{delta().text}
								</span>
							)}
						</Show>
					</div>
				)}
			</For>
		</div>
	);
}
