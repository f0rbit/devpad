import IslandBoundary from "@/components/solid/pipelines/island-boundary";
import { Empty, Input, Select } from "@f0rbit/ui";
import type { PulseEventRow } from "@devpad/api";
import { createMemo, createSignal, For, Show } from "solid-js";
import PulseEventList from "./pulse-event-list";
import PulseReadError from "./pulse-read-error";
import { log_view, type PulseReadError as ReadError } from "./pulse-model";

type PulseLogsProps = {
	logs: PulseEventRow[] | null;
	error?: ReadError | null;
};

const LEVELS = ["all", "fatal", "error", "warn", "info", "debug", "trace"] as const;

const field_value = (e: Event): string =>
	e.currentTarget instanceof HTMLInputElement || e.currentTarget instanceof HTMLSelectElement
		? e.currentTarget.value
		: "";

export default function PulseLogs(props: PulseLogsProps) {
	return (
		<IslandBoundary component="PulseLogs">
			<PulseLogsContent {...props} />
		</IslandBoundary>
	);
}

function PulseLogsContent(props: PulseLogsProps) {
	const [search, setSearch] = createSignal("");
	const [level, setLevel] = createSignal<string>("all");

	const filtered = createMemo(() => {
		const q = search().toLowerCase().trim();
		const lv = level();
		return (props.logs ?? [])
			.map((log) => ({ log, view: log_view(log) }))
			.filter(({ log, view }) => {
				if (lv !== "all" && (log.level ?? "").toLowerCase() !== lv) return false;
				if (!q) return true;
				return `${view.message} ${log.url ?? ""}`.toLowerCase().includes(q);
			});
	});

	const items = () =>
		filtered().map(({ log, view }) => ({
			key: String(log.id),
			view,
			at: log.ts,
		}));

	return (
		<div class="stack">
			<Show when={props.error}>{(error) => <PulseReadError error={error()} />}</Show>

			<div class="pulse-filters">
				<Input
					class="pulse-filter-search"
					placeholder="search logs…"
					aria-label="search logs"
					value={search()}
					onInput={(e: Event) => setSearch(field_value(e))}
				/>
				<Select aria-label="level" value={level()} onChange={(e: Event) => setLevel(field_value(e))}>
					<For each={LEVELS}>
						{(lv) => (
							<option value={lv} selected={lv === level()}>
								{lv}
							</option>
						)}
					</For>
				</Select>
			</div>

			<Show
				when={items().length > 0}
				fallback={
					!props.error && (
						<Empty
							size="sm"
							title="no logs"
							description={
								(props.logs ?? []).length === 0
									? "no log events recorded in this window."
									: "no logs match the current filter."
							}
						/>
					)
				}
			>
				<PulseEventList items={items()} data-testid="pulse-logs-list" />
			</Show>
		</div>
	);
}
