import { Badge, CodeBlock, ListRow } from "@f0rbit/ui";
import { createSignal, For, Show } from "solid-js";
import { formatRelativeTime } from "@/utils/time-utils";
import { event_meta, type EventView } from "./pulse-model";

/** Plain data only: JSX is created in this component's render, never while mapping rows (hydration keys). */
export type PulseEventItem = {
	key: string;
	view: EventView;
	/** Epoch ms of the latest occurrence, shown as an age. */
	at: number;
	/** Occurrence count for grouped issues ("×12"). */
	count?: number;
	/** Epoch ms of the first occurrence, shown when the row is open. */
	first_seen?: number;
};

const age = (ms: number): string => (Number.isFinite(ms) ? formatRelativeTime(new Date(ms)) : "—");
const iso = (ms: number): string => (Number.isFinite(ms) ? new Date(ms).toISOString() : "");

/**
 * ListRows (type chip · message · count/age · route and version). A row with a
 * stack trace or payload is a toggle; opening it reveals a CodeBlock.
 */
export default function PulseEventList(props: { items: PulseEventItem[]; "data-testid": string }) {
	const [open, set_open] = createSignal<string | null>(null);
	const toggle = (key: string) => {
		set_open((current) => (current === key ? null : key));
	};

	return (
		<div class="pulse-events" data-testid={props["data-testid"]}>
			<For each={props.items}>
				{(item) => {
					const is_open = () => open() === item.key;
					const meta = event_meta(item.view);
					// Slots are built once and passed by reference: ListRow reads each slot prop
					// twice (its `<Show when>` and the body), and a JSX getter would create the
					// element twice, desynchronising SSR hydration keys.
					const leading = (
						<Badge class="pulse-event-chip" shape="square" size="sm" variant={item.view.variant}>
							{item.view.chip}
						</Badge>
					);
					const title = <span class="pulse-event-message">{item.view.message}</span>;
					const trailing = (
						<span class="pulse-event-trailing">
							<Show when={item.count}>
								{(count) => <span class="pulse-mono">×{count().toLocaleString("en-US")}</span>}
							</Show>
							<span title={iso(item.at)}>{age(item.at)}</span>
						</span>
					);
					return (
						<div class="pulse-event">
							<ListRow
								leading={leading}
								title={title}
								subtitle={meta || undefined}
								trailing={trailing}
								onClick={
									item.view.detail
										? () => {
												toggle(item.key);
											}
										: undefined
								}
								selected={is_open()}
							/>
							<Show when={is_open() ? item.view.detail : undefined}>
								{(detail) => (
									<div class="pulse-event-detail">
										<Show when={item.first_seen}>
											{(first) => (
												<span class="text-xs text-faint">
													first seen {age(first())} · last seen {age(item.at)}
												</span>
											)}
										</Show>
										<span class="text-xs text-faint">{detail().label}</span>
										<CodeBlock code={detail().code} language={detail().label === "payload" ? "json" : undefined} />
									</div>
								)}
							</Show>
						</div>
					);
				}}
			</For>
		</div>
	);
}
