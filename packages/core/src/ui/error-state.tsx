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

/**
 * Full-page error (401/404/500) used by the Astro error pages: a left-aligned
 * code line, a prominent heading, a sentence of help and a way out. Its own
 * markup rather than `Empty`, whose small centred title reads as an empty
 * section, not a page. Lowercase title per the copy rules.
 */
export function ErrorState(props: ErrorStateProps) {
	return (
		<section
			class={["error-state", props.class ?? ""].filter(Boolean).join(" ")}
			data-testid={props["data-testid"] ?? "error-state"}
		>
			<Show when={props.code !== undefined}>
				<p class="error-state-code">{props.code}</p>
			</Show>
			<h1 class="error-state-title">{props.title}</h1>
			<Show when={props.description}>
				<p class="error-state-description">{props.description}</p>
			</Show>
			<Show when={props.actions}>
				<div class="row row-sm error-state-actions">{props.actions}</div>
			</Show>
		</section>
	);
}
