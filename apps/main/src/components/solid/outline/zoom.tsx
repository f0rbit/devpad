import { Badge, Breadcrumb, type BreadcrumbItem, Button } from "@f0rbit/ui";
import { createMemo, Show } from "solid-js";
import { run_task } from "@/lib/run-task";
import { sign_off_action } from "@/utils/sign-off";
import Checkpoints from "../review/checkpoints";
import SdlcStepper from "../review/sdlc-stepper";
import ApprovalSignoff from "./approval-signoff";
import { Ring } from "./ring";
import type { OutlineStore } from "./store";

type ZoomHeaderProps = {
	projectName: string;
	store: OutlineStore;
	onZoomTo: (id: string | null) => void;
};

/**
 * Breadcrumb trail + the zoomed node's own header — the outline's "you never
 * see depth, you travel it" surface. At the project root there's no ancestor
 * chain to travel and no single task to head with — the page's own h1 already
 * names the project, so the whole header is suppressed rather than rendering
 * a one-crumb bar that duplicates it.
 */
export function ZoomHeader(props: ZoomHeaderProps) {
	const zoomTask = () => props.store.zoomTask();
	const rollup = () => {
		const task = zoomTask();
		return task ? props.store.rollups[task.id] : undefined;
	};

	// Crumbs travel in place, so each is a button (no href) inside the library Breadcrumb.
	const crumbs = createMemo((): BreadcrumbItem[] => {
		const task = zoomTask();
		if (!task) return [];
		return [
			{
				label: (
					<button
						type="button"
						class="outline-crumb"
						onClick={() => {
							props.onZoomTo(null);
						}}
					>
						{props.projectName}
					</button>
				),
			},
			...props.store
				.ancestors()
				.toReversed()
				.map((ancestor) => ({
					label: (
						<button
							type="button"
							class="outline-crumb"
							onClick={() => {
								props.onZoomTo(ancestor.id);
							}}
						>
							{ancestor.title}
						</button>
					),
				})),
			{ label: task.title },
		];
	});

	/** Human and approval tasks are finished by a person, right here. */
	const action = () => {
		const task = zoomTask();
		return task ? sign_off_action(task) : null;
	};
	const approvalId = () => (action() === "decide" ? zoomTask()?.id : null);

	return (
		<Show when={zoomTask()}>
			{(task) => (
				<div class="outline-zoomhead">
					<Breadcrumb class="outline-crumbs" items={crumbs()} data-testid="outline-crumbs" />

					<div class="outline-zoom-title-row">
						<Ring
							rollup={rollup()}
							size={28}
							auto={task().completion_policy === "auto_children"}
							rippling={props.store.rippling().has(task().id)}
						/>
						<h2 class="outline-zoom-h1" data-testid="outline-zoom-title">
							{task().title}
						</h2>
						<Badge shape="square" size="sm">
							{task().kind}
						</Badge>
						<Show when={task().priority === "HIGH"}>
							<Badge variant="warning" shape="square" size="sm">
								high
							</Badge>
						</Show>
						<Show when={task().completion_policy === "auto_children"}>
							<Badge shape="square" size="sm" title="completes when all its children are done">
								auto
							</Badge>
						</Show>
						<Show when={task().progress === "COMPLETED"}>
							<Badge variant="success" shape="square" size="sm">
								completed
							</Badge>
						</Show>
						<Show when={(rollup()?.subtree_total ?? 0) > 0}>
							<span class="outline-zoom-count">
								{rollup()?.subtree_done}/{rollup()?.subtree_total} done
							</span>
						</Show>
					</div>

					<Show when={task().description}>
						<p class="outline-zoom-description">{task().description}</p>
					</Show>

					<Show when={action() === "complete"}>
						<div>
							<Button
								variant="primary"
								size="sm"
								data-testid="task-signoff"
								disabled={props.store.pending().has(task().id)}
								onClick={() => {
									run_task(props.store.signOff(), { component: "outline", action: "sign-off" });
								}}
							>
								mark done
							</Button>
						</div>
					</Show>
					<Show when={approvalId()} keyed>
						{(_id) => <ApprovalSignoff task={task()} onDecided={props.store.reloadZoom} />}
					</Show>

					<Show when={task().stage}>
						<SdlcStepper task={task()} onAdvanced={props.store.setZoomTask} />
						<Checkpoints task={task()} projectSlug={props.projectName} />
					</Show>
				</div>
			)}
		</Show>
	);
}
