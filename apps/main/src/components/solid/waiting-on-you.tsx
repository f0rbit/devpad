import IslandBoundary from "@/components/solid/pipelines/island-boundary";
import { getBrowserClient } from "@devpad/core/ui/client";
import type { ReviewItem, ReviewItemKind } from "@devpad/api";
import { Badge, Banner, Button, Clamp } from "@f0rbit/ui";
import Link from "lucide-solid/icons/link";
import { createSignal, For, Show } from "solid-js";
import { run_task } from "@/lib/run-task";

export type WaitingOnYouProps = {
	items: ReviewItem[];
};

const KIND_LABEL: Record<ReviewItemKind, string> = {
	signoff: "sign-off",
	annotation: "blocking thread",
	pipeline_gate: "pipeline gate",
	scan_diff: "scan diff",
	human_task: "needs you",
};

const badge_variant_for = (kind: ReviewItemKind) => (kind === "human_task" ? "warning" : undefined);

/**
 * Task B2.4 — "Waiting on you": the human's latency-critical sign-off queue,
 * sourced from the A4.6 `reviews/pending` aggregate (one typed shape across
 * every "needs a human" source). Integration atop /todo, never a page —
 * empty state renders NOTHING, not a zero-state card, per the locked
 * page-vs-integrate decision.
 */
export function WaitingOnYou(props: WaitingOnYouProps) {
	return (
		<IslandBoundary component="WaitingOnYou">
			<WaitingOnYouContent {...props} />
		</IslandBoundary>
	);
}

function WaitingOnYouContent(props: WaitingOnYouProps) {
	const [items, setItems] = createSignal(props.items);
	const [deciding, setDeciding] = createSignal<string | null>(null);
	const [error, setError] = createSignal<string | null>(null);

	const remove = (subject_id: string) => setItems((prev) => prev.filter((i) => i.subject_id !== subject_id));

	const decide = async (item: ReviewItem, decision: "approved" | "changes_requested") => {
		setDeciding(item.subject_id);
		setError(null);
		const result = await getBrowserClient().signoffs.decide(item.subject_id, { decision });
		setDeciding(null);
		if (!result.ok) {
			setError(`Couldn't decide "${item.title}": ${result.error.message}`);
			return;
		}
		remove(item.subject_id);
	};

	/**
	 * D5-A — a human task is completable from the user channel (AD-12).
	 * `ReviewItem` deliberately carries no rev, so "mark done" first fetches
	 * the task, then completes against its `rev`; a 409 (stale rev) refetches
	 * once and retries before surfacing the error.
	 */
	const mark_done = async (item: ReviewItem) => {
		setDeciding(item.subject_id);
		setError(null);
		const client = getBrowserClient();
		const found = await client.tasks.find(item.subject_id);
		if (!found.ok || !found.value) {
			setDeciding(null);
			setError(`Couldn't mark "${item.title}" done: ${found.ok ? "task not found" : found.error.message}`);
			return;
		}
		let done = await client.tasks.done(item.subject_id, { base_rev: found.value.task.rev });
		if (!done.ok && done.error.status_code === 409) {
			const refetched = await client.tasks.find(item.subject_id);
			if (refetched.ok && refetched.value) {
				done = await client.tasks.done(item.subject_id, { base_rev: refetched.value.task.rev });
			}
		}
		setDeciding(null);
		if (!done.ok) {
			setError(`Couldn't mark "${item.title}" done: ${done.error.message}`);
			return;
		}
		remove(item.subject_id);
	};

	return (
		<Show when={items().length > 0}>
			<section class="waiting-on-you" data-testid="waiting-on-you">
				<div class="row row-sm waiting-on-you-head">
					<h2>waiting on you</h2>
					<Badge variant="warning">{items().length}</Badge>
				</div>
				<Show when={error()}>
					<Banner tone="error" size="compact">
						{error()}
					</Banner>
				</Show>
				<div class="waiting-on-you-cards">
					<For each={items()}>
						{(item) => (
							<div class="card card-outline waiting-card" data-testid="waiting-card" data-kind={item.kind}>
								<div class="waiting-card-head">
									<Badge size="sm" variant={badge_variant_for(item.kind)}>
										{KIND_LABEL[item.kind]}
									</Badge>
									<span class="waiting-card-title">{item.title}</span>
								</div>
								<Show when={item.kind === "human_task" && item.instructions}>
									<Clamp lines={2} class="waiting-card-instructions" data-testid="waiting-instructions">
										{item.instructions}
									</Clamp>
								</Show>
								<Show when={item.kind === "human_task" && (item.blocks?.length ?? 0) > 0}>
									<span class="waiting-card-blocks" data-testid="waiting-blocks">
										<Link size={13} />
										blocks: {item.blocks?.join(", ")}
									</span>
								</Show>
								<div class="waiting-card-actions">
									<Show
										when={item.kind === "signoff"}
										fallback={
											<Show
												when={item.kind === "human_task"}
												fallback={
													<a href={item.path} class="waiting-card-link">
														open →
													</a>
												}
											>
												<Button
													variant="secondary"
													size="sm"
													data-testid="waiting-mark-done"
													disabled={deciding() === item.subject_id}
													onClick={() => {
														run_task(mark_done(item), { component: "waiting-on-you", action: "mark-done" });
													}}
												>
													mark done
												</Button>
												<a href={item.path} class="waiting-card-link">
													open →
												</a>
											</Show>
										}
									>
										<Button
											variant="secondary"
											size="sm"
											disabled={deciding() === item.subject_id}
											onClick={() => {
												run_task(decide(item, "approved"), { component: "waiting-on-you", action: "decide" });
											}}
										>
											approve
										</Button>
										<Button
											variant="ghost"
											size="sm"
											disabled={deciding() === item.subject_id}
											onClick={() => {
												run_task(decide(item, "changes_requested"), { component: "waiting-on-you", action: "decide" });
											}}
										>
											request changes
										</Button>
										<a href={item.path} class="waiting-card-link">
											view →
										</a>
									</Show>
								</div>
							</div>
						)}
					</For>
				</div>
			</section>
		</Show>
	);
}
