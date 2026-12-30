import { getBrowserClient } from "@devpad/core/ui/client";
import type { ReviewItem } from "@devpad/api";
import type { TaskRead } from "@devpad/api";
import { Button, Textarea } from "@f0rbit/ui";
import { createSignal, onMount, Show } from "solid-js";
import { run_task } from "@/lib/run-task";
import { card_covers, pending_signoff_of } from "@/utils/sign-off";

type ApprovalSignoffProps = { task: TaskRead; onDecided: () => Promise<void> };

/** The zoomed approval task's decision: it decides the signoff, which is what completes the task. */
export default function ApprovalSignoff(props: ApprovalSignoffProps) {
	const client = getBrowserClient();
	/** `undefined` until loaded. */
	const [pending, setPending] = createSignal<ReviewItem | null | undefined>(undefined);
	const [reason, setReason] = createSignal("");
	const [submitting, setSubmitting] = createSignal(false);
	const [error, setError] = createSignal<string | null>(null);
	const [sentBack, setSentBack] = createSignal(false);

	onMount(() => {
		run_task(
			(async () => {
				const result = await client.reviews.pending();
				if (!result.ok) {
					setError(`Couldn't load the sign-off: ${result.error.message}`);
					return;
				}
				setPending(pending_signoff_of(result.value.items, props.task.id));
			})(),
			{ component: "approval-signoff", action: "load" },
		);
	});

	const decide = async (item: ReviewItem, decision: "approved" | "changes_requested") => {
		setSubmitting(true);
		setError(null);
		const result = await client.signoffs.decide(item.subject_id, { decision, reason: reason().trim() || undefined });
		setSubmitting(false);
		if (!result.ok) {
			setError(result.error.message);
			return;
		}
		setSentBack(decision === "changes_requested");
		setPending(null);
		await props.onDecided();
	};

	const offered = () => {
		const item = pending();
		return item && !card_covers(props.task, item) ? item : null;
	};

	return (
		<div class="stack stack-sm" data-testid="approval-signoff">
			<Show when={error()}>
				<p class="text-xs text-error" data-testid="task-signoff-error">
					{error()}
				</p>
			</Show>
			<Show when={pending() === null}>
				<p class="text-xs text-faint">{sentBack() ? "Changes requested." : "No pending sign-off for this task."}</p>
			</Show>
			<Show when={offered()}>
				{(item) => (
					<>
						<Textarea
							placeholder="reason (optional)"
							value={reason()}
							onInput={(e) => {
								setReason(e.currentTarget.value);
							}}
						/>
						<div class="checkpoint-actions">
							<Button
								variant="primary"
								size="sm"
								data-testid="task-signoff"
								disabled={submitting()}
								onClick={() => {
									run_task(decide(item(), "approved"), { component: "approval-signoff", action: "decide" });
								}}
							>
								approve
							</Button>
							<Button
								variant="ghost"
								size="sm"
								data-testid="task-request-changes"
								disabled={submitting()}
								onClick={() => {
									run_task(decide(item(), "changes_requested"), { component: "approval-signoff", action: "decide" });
								}}
							>
								request changes
							</Button>
							<a href={item().path} class="checkpoint-doc-link">
								view what's being approved →
							</a>
						</div>
					</>
				)}
			</Show>
		</div>
	);
}
