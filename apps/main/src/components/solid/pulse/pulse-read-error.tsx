import { Banner, CodeBlock, Collapsible } from "@f0rbit/ui";
import { onMount, Show } from "solid-js";
import { log } from "@/lib/pulse";
import type { PulseReadError as PulseReadErrorData } from "./pulse-model";

/** A failed pulse read: a short human title, the status, and the raw detail behind a disclosure — never a dump. */
export default function PulseReadError(props: { error: PulseReadErrorData }) {
	onMount(() => {
		log.warning("pulse read failed", {
			title: props.error.title,
			status: props.error.status,
			detail: props.error.detail.slice(0, 1024),
		});
	});
	return (
		<Banner tone="error" title={props.error.title} data-testid="pulse-read-error">
			<div class="stack stack-sm">
				<Show when={props.error.status}>{(status) => <span>pulse answered {status()}. try again later.</span>}</Show>
				<Collapsible trigger="details">
					<CodeBlock code={props.error.detail} />
				</Collapsible>
			</div>
		</Banner>
	);
}
