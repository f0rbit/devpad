import { Empty } from "@f0rbit/ui";
import { type JSX, Show } from "solid-js";

export type ErrorStateProps = {
	/** HTTP-ish code shown above the title, e.g. 404. */
	code?: number | string;
	title: string;
	description?: string;
	/** Buttons/links; one `variant="primary"` at most. */
	actions?: JSX.Element;
	class?: string;
	"data-testid"?: string;
};

/** Full-page error (401/404/500) used by the Astro error pages. Lowercase title per the copy rules. */
export function ErrorState(props: ErrorStateProps) {
	return (
		<section
			class={["error-state", props.class ?? ""].filter(Boolean).join(" ")}
			data-testid={props["data-testid"] ?? "error-state"}
		>
			<Show when={props.code !== undefined}>
				<p class="error-state-code font-mono text-faint">{props.code}</p>
			</Show>
			<Empty title={props.title} description={props.description}>
				<Show when={props.actions}>
					<div class="row row-sm error-state-actions">{props.actions}</div>
				</Show>
			</Empty>
		</section>
	);
}
