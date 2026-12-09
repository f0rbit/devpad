import IslandBoundary from "@/components/solid/pipelines/island-boundary";
import { Card, Empty, MiniChart } from "@f0rbit/ui";
import type { PulseLatencyResult } from "@devpad/api";
import { Show } from "solid-js";
import PulseKpis from "./pulse-kpis";
import PulseReadError from "./pulse-read-error";
import {
	latency_series,
	minute_label,
	RANGE_LABEL,
	RANGE_MS,
	type PulseRange,
	type PulseReadError as ReadError,
} from "./pulse-model";

type PulseRequestsProps = {
	latency: PulseLatencyResult | null;
	range: PulseRange;
	error?: ReadError | null;
};

const fmt_ms = (n: number | null | undefined): string =>
	typeof n === "number" ? `${Math.round(n).toLocaleString("en-US")} ms` : "—";

const axis_ms = (n: number): string => `${Math.round(n).toLocaleString("en-US")}ms`;

export default function PulseRequests(props: PulseRequestsProps) {
	return (
		<IslandBoundary component="PulseRequests">
			<PulseRequestsContent {...props} />
		</IslandBoundary>
	);
}

function PulseRequestsContent(props: PulseRequestsProps) {
	const percentiles = () => props.latency?.percentiles ?? {};
	const buckets = () => props.latency?.by_minute ?? [];
	const span = () => {
		const all = buckets();
		return all.length > 1 ? all[all.length - 1].ts - all[0].ts : 0;
	};

	return (
		<div class="stack">
			<Show when={props.error}>{(error) => <PulseReadError error={error()} />}</Show>

			<Show
				when={buckets().length > 0}
				fallback={
					!props.error && (
						<Empty
							size="sm"
							title="no request data"
							description="latency stats appear once your project starts reporting request timings."
						/>
					)
				}
			>
				<PulseKpis
					label="latency percentiles"
					kpis={[
						{ id: "p50", label: "p50", value: fmt_ms(percentiles()["50"]), delta: null },
						{ id: "p95", label: "p95", value: fmt_ms(percentiles()["95"]), delta: null },
						{ id: "p99", label: "p99", value: fmt_ms(percentiles()["99"]), delta: null },
					]}
				/>
				<Card>
					<div class="row row-between">
						<span class="pulse-card-title">latency</span>
						<span class="text-sm text-faint">{RANGE_LABEL[props.range]}</span>
					</div>
					<div class="pulse-chart">
						<MiniChart
							size="full"
							series={latency_series(props.latency)}
							formatY={axis_ms}
							formatX={minute_label(span(), RANGE_MS[props.range])}
							ariaLabel={`request latency percentiles, ${RANGE_LABEL[props.range]}`}
						/>
					</div>
				</Card>
			</Show>
		</div>
	);
}
