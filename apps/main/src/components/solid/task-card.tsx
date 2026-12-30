import { AiProvenance, due_state_of, StatusBadge } from "@devpad/core/ui";
import { getBrowserClient } from "@devpad/core/ui/client";
import {
	clip_summary,
	type Project,
	type Task,
	type TaskWithDetails,
	type UpsertTag,
	type UpstreamBlocker,
} from "@devpad/schema";
import { Tooltip } from "@f0rbit/ui";
import Circle from "lucide-solid/icons/circle";
import CircleCheck from "lucide-solid/icons/circle-check";
import CircleDot from "lucide-solid/icons/circle-dot";
import Link from "lucide-solid/icons/link";
import Square from "lucide-solid/icons/square";
import SquareCheck from "lucide-solid/icons/square-check";
import SquareDot from "lucide-solid/icons/square-dot";
import Target from "lucide-solid/icons/target";
import { createSignal, For, onMount, Show } from "solid-js";
import { IssueChip, UpstreamChip } from "@/components/solid/issue-chip";
import { TagBadge } from "@/components/solid/tag-editor";
import { log } from "@/lib/pulse";
import { run_task } from "@/lib/run-task";
import { short_ref } from "@/utils/github-issue";
import { awaits_signoff, decision_href, is_signoff_required } from "@/utils/sign-off";
import {
	advanceTaskProgress,
	formatDueDate,
	getProgressIconType,
	isProgressClickable,
	is_completion_locked,
	priority_flag_of,
} from "@/utils/task-status";

type Props = {
	task: TaskWithDetails;
	project: Project | null;
	user_tags: UpsertTag[];
	view?: "list" | "grid";
	class?: string;
	update?: (id: string, updates: Partial<Task>) => void;
	draw_project?: boolean;
	/** Set on a project's own list: the project implies the repo, so issue refs shorten to `#n`. */
	in_project?: { slug: string; repo_owner: string | null; upstream: UpstreamBlocker[] };
};

const GoalInfo = ({ goal_id }: { goal_id: string }) => {
	const [goalName, setGoalName] = createSignal<string | null>(null);

	const load = async () => {
		try {
			const apiClient = getBrowserClient();
			const result = await apiClient.goals.find(goal_id);
			if (result.ok && result.value) {
				setGoalName(result.value.name);
			}
		} catch (error) {
			log.error("Failed to fetch goal", error);
		}
	};

	onMount(() => {
		run_task(load(), { component: "task-card", action: "load-goal" });
	});

	if (!goalName()) return null;

	return (
		<span class="row row-sm" title={`goal: ${goalName() ?? ""}`}>
			<Target size={14} />
			<span>{goalName()}</span>
		</span>
	);
};

export const TaskCard = (props: Props) => {
	const { task: fetched_task, project, user_tags } = props;
	const { task, tags } = fetched_task;

	const tag_list = tags
		.map((tag_id) => {
			return user_tags.find((tag) => tag.id === tag_id) ?? null;
		})
		.filter(Boolean) as UpsertTag[];

	const [progressError, setProgressError] = createSignal<string | null>(null);

	const open_decision = () => {
		window.location.assign(decision_href(props.in_project?.slug ?? project?.project_id ?? null, task.id));
	};

	const progress = async () => {
		setProgressError(null);
		if (await awaits_signoff(task, () => getBrowserClient().reviews.pending())) {
			open_decision();
			return;
		}
		await advanceTaskProgress(
			task.id,
			task.owner_id,
			task.progress,
			{
				onSuccess: (newProgress) => props.update?.(task.id, { progress: newProgress }),
				onError: (error) => {
					if (is_signoff_required(error)) open_decision();
					else setProgressError(error.message);
				},
			},
			is_completion_locked(fetched_task),
		);
	};

	const has_linked = !!fetched_task.codebase_tasks;

	// Only apply card styling in grid view
	const cardClass = props.view === "grid" ? "card" : "";
	const containerClass = cardClass ? `${cardClass} stack stack-sm` : "stack stack-sm";

	return (
		<div class={`${containerClass} task-card`}>
			<div>
				<span class="progress-icon">
					<TaskProgress
						progress={task.progress}
						onClick={() => {
							run_task(progress(), { component: "task-card", action: "advance" });
						}}
						type="box"
						locked={is_completion_locked(fetched_task)}
						issue_number={fetched_task.issue?.number ?? null}
					/>
				</span>
				<span>
					<a href={`/todo/${task.id}`} class="task-title">
						{task.title}
					</a>
				</span>
			</div>
			{task.summary && (
				<p class="task-summary" title={task.summary}>
					{clip_summary(task.summary)}
				</p>
			)}
			<div class="stack stack-sm task-card-meta">
				<Show when={progressError()}>
					<p class="text-xs text-error" role="alert" data-testid="task-card-error">
						{progressError()}
					</p>
				</Show>
				{tag_list.length > 0 && (
					<span class="row row-sm">
						<For each={tag_list}>
							{(tag) => tag.render && <TagBadge name={() => tag.title} colour={() => tag.color ?? null} />}
						</For>
					</span>
				)}
				<span class="row row-sm task-card-line">
					{has_linked && (
						<span class="row" title="linked to a codebase">
							<Link size={14} />
						</span>
					)}
					<PriorityFlag task={task} />
					<DueDate date={task.end_time} />
					{fetched_task.issue && (
						<IssueChip
							issue={fetched_task.issue}
							text={
								props.in_project
									? `#${String(fetched_task.issue.number)}`
									: short_ref(fetched_task.issue.repo, fetched_task.issue.number, null)
							}
						/>
					)}
					{props.in_project && props.in_project.upstream.length > 0 && (
						<UpstreamChip
							blockers={props.in_project.upstream}
							now={new Date()}
							contextOwner={props.in_project.repo_owner}
						/>
					)}
					{task.goal_id && <GoalInfo goal_id={task.goal_id} />}
					{project && props.draw_project && (
						<a href={`/project/${encodeURIComponent(project.project_id)}/tasks`} class="task-card-project">
							{project.name}
						</a>
					)}
					<span class="task-card-provenance">
						<AiProvenance created_by={task.created_by} modified_by={task.modified_by} />
					</span>
				</span>
			</div>
		</div>
	);
};

const PriorityFlag = (props: { task: TaskWithDetails["task"] }) => (
	<Show when={priority_flag_of(props.task)}>
		{(priority) => <StatusBadge kind="priority" value={priority()} size="sm" icon data-testid="task-priority" />}
	</Show>
);

/** Due chip from the shared due map: error when overdue, warning when due soon, neutral later; nothing without a date. */
const DueDate = (props: { date: string | null }) => {
	const state = () => due_state_of(props.date, new Date());
	return (
		<Show when={props.date !== null && state() !== "none"}>
			<StatusBadge kind="due" value={state()} size="sm" icon label={formatDueDate(props.date)} data-testid="task-due" />
		</Show>
	);
};

export function TaskProgress({
	progress,
	onClick,
	type,
	locked = false,
	issue_number = null,
}: {
	progress: TaskWithDetails["task"]["progress"];
	onClick: () => void;
	type: "box" | "circle";
	/** The task's completion is github-owned (AD-7): IN_PROGRESS can't be clicked through to done. */
	locked?: boolean;
	/** Issue number for the locked tooltip: "close #n on github to finish". */
	issue_number?: number | null;
}) {
	const iconType = getProgressIconType(progress, type);
	const clickable = isProgressClickable(progress, locked);

	// Map icon types to components
	const IconComponent = (() => {
		switch (iconType) {
			case "Square":
				return Square;
			case "SquareDot":
				return SquareDot;
			case "SquareCheck":
				return SquareCheck;
			case "Circle":
				return Circle;
			case "CircleDot":
				return CircleDot;
			case "CircleCheck":
				return CircleCheck;
			default:
				return Square;
		}
	})();

	if (clickable) {
		return (
			<a role="button" onClick={onClick}>
				<IconComponent size={16} />
			</a>
		);
	}

	const icon = <IconComponent size={16} />;

	// Locked and still open on github: the click is a dead end until the issue closes.
	if (locked && progress !== "COMPLETED") {
		const hint =
			issue_number != null
				? `close #${String(issue_number)} on github to finish`
				: "close the issue on github to finish";
		return (
			<Tooltip content={hint}>
				<span class="task-progress-done" data-testid="task-progress-locked">
					{icon}
				</span>
			</Tooltip>
		);
	}

	return <span class="task-progress-done">{icon}</span>;
}
