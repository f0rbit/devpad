import { ProgressRing } from "@f0rbit/ui";
import type { RollupCounts } from "./types";

type RingProps = {
	rollup: RollupCounts | undefined;
	size: number;
	auto: boolean;
	rippling: boolean;
};

/** Progress ring for a parent row — the subtree fraction from the rollup cache, never recounted client-side. */
export function Ring(props: RingProps) {
	const done = () => props.rollup?.subtree_done ?? 0;
	const total = () => props.rollup?.subtree_total ?? 0;

	return (
		<span class={`outline-ringwrap${props.rippling ? " outline-ripple" : ""}`}>
			<ProgressRing
				value={done()}
				max={Math.max(total(), 1)}
				size={props.size}
				tone={total() > 0 && done() >= total() ? "success" : "accent"}
				label={`${String(done())} of ${String(total())} done`}
			/>
			{props.auto && <span class="outline-ring-auto-dot" />}
		</span>
	);
}
