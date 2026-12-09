import { CodeBlock } from "@f0rbit/ui";
import { Show } from "solid-js";

type VersionSetDiffProps = {
	current: Record<string, unknown>;
	previous?: Record<string, unknown>;
};

const MAX_LINES = 50;

/** Pretty JSON, capped at MAX_LINES with a trailing "..." so a large set can't blow out the layout. */
const format_json = (obj: Record<string, unknown>): string => {
	const lines = JSON.stringify(obj, null, 2).split("\n");
	return lines.length > MAX_LINES ? [...lines.slice(0, MAX_LINES), "..."].join("\n") : lines.join("\n");
};

/** Side-by-side previous/current version-set JSON; just the current set when there is no predecessor. */
export default function VersionSetDiff(props: VersionSetDiffProps) {
	return (
		<Show when={props.previous} fallback={<CodeBlock language="json" code={format_json(props.current)} />}>
			{(previous) => (
				<div class="version-set-diff">
					<div class="stack stack-sm">
						<span class="text-sm text-muted">previous</span>
						<CodeBlock language="json" code={format_json(previous())} />
					</div>
					<div class="stack stack-sm">
						<span class="text-sm text-muted">current</span>
						<CodeBlock language="json" code={format_json(props.current)} />
					</div>
				</div>
			)}
		</Show>
	);
}
