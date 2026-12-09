import IslandBoundary from "@/components/solid/pipelines/island-boundary";
import { Card, Empty, MiniChart } from "@f0rbit/ui";
import type { PulseSummary } from "@devpad/api";
import { pulseSummaryHasData } from "@devpad/api";
import { Show } from "solid-js";
import PulseKpis from "./pulse-kpis";
import PulseReadError from "./pulse-read-error";
import {
	overview_series,
	RANGE_LABEL,
	type PulseRange,
	type PulseReadError as ReadError,
	summary_kpis,
} from "./pulse-model";

type PulseOverviewProps = {
	summary: PulseSummary | null;
	/** The prior window's summary; null means no deltas are shown. */
	previous: PulseSummary | null;
	range: PulseRange;
	/** A failed summary read; replaces the summary entirely. */
	error?: ReadError | null;
};

export default function PulseOverview(props: PulseOverviewProps) {
	return (
		<IslandBoundary component="PulseOverview">
			<PulseOverviewContent {...props} />
		</IslandBoundary>
	);
}

function PulseOverviewContent(props: PulseOverviewProps) {
	return (
		<div class="stack">
			<Show when={props.error}>{(error) => <PulseReadError error={error()} />}</Show>
			<Show
				when={!props.error && pulseSummaryHasData(props.summary) ? props.summary : null}
				fallback={
					<Show when={!props.error}>
						<Empty
							size="sm"
							title="no analytics data yet"
							description="once your project starts emitting events, summary stats will appear here."
						/>
					</Show>
				}
			>
				{(summary) => (
					<>
						<PulseKpis kpis={summary_kpis(summary(), props.previous)} label="pulse summary" />
						<Card>
							<div class="row row-between">
								<span class="pulse-card-title">pageviews · errors</span>
								<span class="text-sm text-faint">{RANGE_LABEL[props.range]}</span>
							</div>
							<div class="pulse-chart">
								<MiniChart
									size="full"
									series={overview_series(summary().by_day)}
									ariaLabel={`pageviews and errors, ${RANGE_LABEL[props.range]}`}
									empty={
										<>
											<b>no pageviews in this window</b>
											events arrive once the pulse SDK is installed
										</>
									}
								/>
							</div>
						</Card>
					</>
				)}
			</Show>
		</div>
	);
}
