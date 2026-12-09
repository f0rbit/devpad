/**
 * @module solid/pipelines/DispatchStatusPanel
 *
 * External deploy mode (#155) — dispatch ledger for an external run plus the
 * human re-dispatch control.
 *
 * Fetches via `client.pipelines.dispatches(run_id)` on mount. One ListRow per
 * stage: dispatch StatusBadge, stage name, commit SHA, and error text.
 * When any production dispatch row is `failed`, the re-dispatch button is
 * offered (human action — the browser client is always the user channel, and
 * the worker proxy enforces `auth_channel === "user"` server-side anyway).
 * On success the page reloads to show the resulting state.
 *
 * Deps: unreachable orchestrator surfaces the fetch error in the panel;
 * non-dispatch runs render the empty state — the page-level degraded banner
 * owns the total-failure surface.
 */

import type { PipelineDispatches } from "@devpad/api";
import { StatusBadge } from "@devpad/core/ui";
import { getBrowserClient } from "@devpad/core/ui/client";
import { Banner, Button, Empty, ListRow, Skeleton } from "@f0rbit/ui";
import { createSignal, For, onMount, Show } from "solid-js";
import { run_task } from "@/lib/run-task";
import IslandBoundary from "@/components/solid/pipelines/island-boundary";
import { short_sha } from "@/utils/pipeline-external";

type DispatchStatusPanelProps = {
	run_id: string;
};

export default function DispatchStatusPanel(props: DispatchStatusPanelProps) {
	return (
		<IslandBoundary component="DispatchStatusPanel" run_id={props.run_id}>
			<DispatchStatusPanelContent {...props} />
		</IslandBoundary>
	);
}

const DispatchStatusPanelContent = (props: DispatchStatusPanelProps) => {
	const [result, setResult] = createSignal<PipelineDispatches | null>(null);
	const [loading, setLoading] = createSignal(true);
	const [redispatching, setRedispatching] = createSignal(false);
	const [error, setError] = createSignal<string | null>(null);

	const load = async () => {
		const client = getBrowserClient();
		const outcome = await client.pipelines.dispatches(props.run_id);
		setLoading(false);
		if (!outcome.ok) {
			setError(outcome.error.message);
			return;
		}
		setResult(outcome.value);
	};

	onMount(() => {
		run_task(load(), { component: "dispatch-status", action: "load" });
	});

	const dispatches = () => result()?.dispatches ?? [];
	const has_failed_dispatch = () => dispatches().some((d) => d.stage_name === "production" && d.status === "failed");

	const redispatch = async () => {
		setRedispatching(true);
		setError(null);
		const client = getBrowserClient();
		const outcome = await client.pipelines.redispatch(props.run_id);
		if (!outcome.ok) {
			setRedispatching(false);
			setError(outcome.error.message);
			return;
		}
		window.location.reload();
	};

	return (
		<div class="stack stack-sm" data-testid="dispatch-status">
			<Show when={loading()}>
				<Skeleton rows={1} label="loading dispatches" />
			</Show>
			<Show when={error()}>
				<Banner tone="error" size="compact" data-testid="dispatch-error">
					{error()}
				</Banner>
			</Show>
			<Show when={dispatches().length > 0}>
				<div class="run-dispatch-list">
					<For each={dispatches()}>
						{(d) => {
							// Slots built once (AGENTS.md, "Slot props read twice").
							const leading = <StatusBadge kind="dispatch" value={d.status} />;
							const title = <span class="font-mono">{d.stage_name}</span>;
							const subtitle = (
								<Show when={d.error} fallback={d.commit_sha ? `commit ${short_sha(d.commit_sha)}` : undefined}>
									<span class="run-dispatch-error">{d.error}</span>
								</Show>
							);
							const trailing = (
								<Show when={d.commit_sha}>
									{(sha) => (
										<code class="font-mono text-xs text-faint" title={sha()}>
											{short_sha(sha())}
										</code>
									)}
								</Show>
							);
							return (
								<ListRow
									data-testid={`dispatch-row-${d.stage_name}`}
									leading={leading}
									title={title}
									subtitle={subtitle}
									trailing={trailing}
								/>
							);
						}}
					</For>
				</div>
			</Show>
			<Show when={!loading() && result() !== null && dispatches().length === 0}>
				<Empty size="sm" title="no dispatches" description="No CI dispatch has been requested for this run yet." />
			</Show>
			<Show when={has_failed_dispatch()}>
				<div class="row row-sm">
					<Button
						size="sm"
						variant="secondary"
						loading={redispatching()}
						disabled={redispatching()}
						data-testid="dispatch-redispatch"
						onClick={() => {
							run_task(redispatch(), { component: "dispatch-status", action: "redispatch" });
						}}
					>
						re-dispatch
					</Button>
				</div>
			</Show>
		</div>
	);
};
