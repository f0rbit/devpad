import IslandBoundary from "@/components/solid/pipelines/island-boundary";
import type { PulseSummary } from "@devpad/api";
import { pulseSummaryHasData } from "@devpad/api";
import { Card, MiniChart } from "@f0rbit/ui";
import { Match, Switch } from "solid-js";
import { widget_series } from "../pulse/pulse-model";

type PulseWidgetProps = {
	projectSlug: string;
	summary: PulseSummary | null;
	error?: string | null;
};

const count = (n: number | undefined): string => (n ?? 0).toLocaleString("en-US");

export default function PulseWidget(props: PulseWidgetProps) {
	return (
		<IslandBoundary component="PulseWidget">
			<PulseWidgetContent {...props} />
		</IslandBoundary>
	);
}

function PulseWidgetContent(props: PulseWidgetProps) {
	const href = () => `/project/${props.projectSlug}/pulse`;
	const errors = () => props.summary?.errors ?? 0;

	return (
		<Card class="pulse-widget" data-testid="pulse-widget">
			<div class="row row-between">
				<a class="pulse-card-title" href={href()}>
					pulse
				</a>
				<span class="text-xs text-faint">pageviews · 7 days</span>
			</div>
			<Switch
				fallback={
					<>
						<div class="row row-between">
							<span class="pulse-widget-value">{count(props.summary?.pageviews)}</span>
							<a
								class="text-xs pulse-widget-errors"
								data-has-errors={errors() > 0 ? "" : undefined}
								href={`${href()}?tab=errors`}
							>
								{count(errors())} {errors() === 1 ? "error" : "errors"}
							</a>
						</div>
						<div class="pulse-chart">
							<MiniChart
								size="compact"
								series={widget_series(props.summary?.by_day ?? [])}
								ariaLabel="pageviews, last 7 days"
								empty={<b>no pageviews in this window</b>}
							/>
						</div>
					</>
				}
			>
				<Match when={props.error === "pulse_unreachable"}>
					<p class="text-sm text-faint">analytics offline</p>
				</Match>
				<Match when={props.error}>
					<p class="text-sm text-faint">couldn't load analytics</p>
				</Match>
				<Match when={!pulseSummaryHasData(props.summary)}>
					<p class="text-sm text-faint">
						no analytics yet · <a href={href()}>set up pulse</a>
					</p>
				</Match>
			</Switch>
		</Card>
	);
}
