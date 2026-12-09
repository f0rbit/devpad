import IslandBoundary from "@/components/solid/pipelines/island-boundary";
import { Empty } from "@f0rbit/ui";
import type { PulseErrorIssue } from "@devpad/api";
import { Show } from "solid-js";
import PulseEventList from "./pulse-event-list";
import PulseReadError from "./pulse-read-error";
import { error_view, type PulseReadError as ReadError } from "./pulse-model";

type PulseErrorsProps = {
	issues: PulseErrorIssue[] | null;
	error?: ReadError | null;
};

export default function PulseErrors(props: PulseErrorsProps) {
	return (
		<IslandBoundary component="PulseErrors">
			<PulseErrorsContent {...props} />
		</IslandBoundary>
	);
}

function PulseErrorsContent(props: PulseErrorsProps) {
	const items = () =>
		(props.issues ?? []).map((issue) => ({
			key: issue.fingerprint,
			view: error_view(issue),
			at: issue.last_seen,
			count: issue.count,
			first_seen: issue.first_seen,
		}));

	return (
		<div class="stack">
			<Show when={props.error}>{(error) => <PulseReadError error={error()} />}</Show>

			<Show
				when={items().length > 0}
				fallback={
					!props.error && (
						<Empty
							size="sm"
							title="no errors recorded"
							description="when the pulse SDK reports errors, grouped issues will appear here."
						/>
					)
				}
			>
				<PulseEventList items={items()} data-testid="pulse-errors-list" />
			</Show>
		</div>
	);
}
