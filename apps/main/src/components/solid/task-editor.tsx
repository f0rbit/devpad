import IslandBoundary from "@/components/solid/pipelines/island-boundary";
import { bind_value, EditorShell, type EditorField } from "@devpad/core/ui";
import { getBrowserClient } from "@devpad/core/ui/client";
import type { HistoryAction, Project, TagWithTypedColor, TaskWithDetails, UpsertTag } from "@devpad/schema";
import { Banner, Button, CodeBlock, Collapsible, Input, Section, Select, Textarea } from "@f0rbit/ui";
import { createSignal, For, Show } from "solid-js";
import { createStore } from "solid-js/store";
import { GoalSelector } from "@/components/solid/goal-selector";
import HistoryTimeline from "@/components/solid/history-timeline";
import { ProjectSelector } from "@/components/solid/project-selector";
import { TagPicker } from "@/components/solid/tag-picker";
import { log } from "@/lib/pulse";
import { run_task } from "@/lib/run-task";
import { buildCodeContext, formatCodeLocation } from "@/utils/code-utils";
import { getProjectContext } from "@/utils/project-context";
import {
	PRIORITY_OPTIONS,
	PROGRESS_OPTIONS,
	type Priority,
	type Progress,
	VISIBILITY_OPTIONS,
	type Visibility,
} from "@/utils/task-status";
import { formatRelativeTime } from "@/utils/time-utils";

type Props = {
	task: TaskWithDetails | null;
	user_tags: TagWithTypedColor[];
	current_tags: UpsertTag[];
	history: HistoryAction[];
	user_id: string;
	project_map: Record<string, Project>;
	default_project_id?: string | null;
	default_goal_id?: string | null;
};

type RequestState = "idle" | "saving" | "saved" | "error";

const REQUEST_LABEL: Record<RequestState, string> = {
	idle: "",
	saving: "saving…",
	saved: "saved",
	error: "not saved",
};

const TaskEditorContent = ({
	task,
	user_tags,
	current_tags,
	history,
	user_id,
	project_map,
	default_project_id,
	default_goal_id,
}: Props) => {
	const [state, setState] = createStore({
		title: task?.task.title ?? "",
		summary: task?.task.summary ?? null,
		description: task?.task.description ?? null,
		progress: task?.task.progress ?? "UNSTARTED",
		visibility: task?.task.visibility ?? "PRIVATE",
		start_time: task?.task.start_time ?? null,
		end_time: task?.task.end_time ?? null,
		priority: task?.task.priority ?? "LOW",
		project_id: default_project_id ?? task?.task.project_id ?? getProjectContext()?.id ?? null,
		goal_id: default_goal_id ?? task?.task.goal_id ?? null,
	});
	const [currentTags, setCurrentTags] = createSignal(current_tags);
	const [requestState, setRequestState] = createSignal<RequestState>("idle");
	const [error, setError] = createSignal<string | null>(null);

	const project_disabled = () => !!(task?.task.project_id && task.codebase_tasks) || !!default_project_id;

	const saveTask = async () => {
		setRequestState("saving");
		setError(null);

		const result = await getBrowserClient().tasks.upsert({
			id: task?.task.id ?? null,
			title: state.title,
			summary: state.summary === "" ? null : state.summary,
			description: state.description === "" ? null : state.description,
			progress: state.progress,
			visibility: state.visibility,
			start_time: state.start_time === "" ? null : state.start_time,
			end_time: state.end_time === "" ? null : state.end_time,
			priority: state.priority,
			owner_id: user_id,
			project_id: state.project_id,
			goal_id: state.goal_id,
			tags: currentTags(),
		});

		if (!result.ok) {
			log.error("Error saving task", undefined, { error: result.error });
			setError(result.error.message);
			setRequestState("error");
			return;
		}

		setRequestState("saved");
		if (task?.task.id == null) {
			window.location.href = `/todo/${result.value.task.id}`;
			return;
		}
		setTimeout(() => {
			setRequestState("idle");
		}, 5000);
	};

	const goal_control = (project_id: string | null) => (
		<GoalSelector
			project_id={project_id}
			goal_id={state.goal_id}
			onChange={(goal_id) => {
				setState({ goal_id });
			}}
			disabled={project_disabled()}
		/>
	);

	const fields: EditorField[] = [
		{
			label: "progress",
			id: "progress",
			control: (
				<Select
					id="progress"
					value={state.progress}
					onChange={(e) => {
						setState({ progress: e.currentTarget.value as Progress });
					}}
				>
					<For each={PROGRESS_OPTIONS}>
						{(option) => (
							<option value={option.value} selected={state.progress === option.value}>
								{option.label}
							</option>
						)}
					</For>
				</Select>
			),
		},
		{
			label: "priority",
			id: "priority",
			control: (
				<Select
					id="priority"
					value={state.priority}
					onChange={(e) => {
						setState({ priority: e.currentTarget.value as Priority });
					}}
				>
					<For each={PRIORITY_OPTIONS}>
						{(option) => (
							<option value={option.value} selected={state.priority === option.value}>
								{option.label}
							</option>
						)}
					</For>
				</Select>
			),
		},
		{
			label: "project",
			id: "project-selector",
			control: (
				<ProjectSelector
					project_map={project_map}
					default_id={state.project_id}
					callback={(p) => {
						setState({ project_id: p });
					}}
					disabled={project_disabled()}
				/>
			),
		},
		{
			label: "goal",
			id: "goal-selector",
			control: (
				<Show when={state.project_id} keyed fallback={goal_control(null)}>
					{(project_id) => goal_control(project_id)}
				</Show>
			),
		},
		{
			label: "due",
			id: "end_time",
			control: (
				<Input
					type="datetime-local"
					id="end_time"
					value={state.end_time ?? ""}
					onInput={(e) => {
						setState({ end_time: e.currentTarget.value });
					}}
				/>
			),
		},
		{
			label: "starts",
			id: "start_time",
			control: (
				<Input
					type="datetime-local"
					id="start_time"
					value={state.start_time ?? ""}
					onInput={(e) => {
						setState({ start_time: e.currentTarget.value });
					}}
				/>
			),
		},
		{
			label: "visibility",
			id: "visibility",
			control: (
				<Select
					id="visibility"
					value={state.visibility}
					onChange={(e) => {
						setState({ visibility: e.currentTarget.value as Visibility });
					}}
				>
					<For each={VISIBILITY_OPTIONS}>
						{(option) => (
							<option value={option.value} selected={state.visibility === option.value}>
								{option.label}
							</option>
						)}
					</For>
				</Select>
			),
		},
		{
			label: "summary",
			id: "summary",
			wide: true,
			control: (
				<Input
					id="summary"
					placeholder="one line on what this is"
					value={state.summary ?? ""}
					onInput={(e) => {
						setState({ summary: e.currentTarget.value });
					}}
				/>
			),
		},
		{
			label: "description",
			id: "description",
			wide: true,
			control: (
				<Textarea
					id="description"
					rows={4}
					ref={bind_value(() => state.description ?? "")}
					onInput={(e) => {
						setState({ description: e.currentTarget.value });
					}}
				/>
			),
		},
		{
			label: "tags",
			id: "tags",
			wide: true,
			control: (
				<TagPicker
					currentTags={currentTags()}
					availableTags={user_tags}
					owner_id={user_id}
					onChange={(t) => setCurrentTags(t)}
				/>
			),
		},
	];

	const status = task?.task
		? `updated ${formatRelativeTime(new Date(task.task.updated_at))}`
		: "new task · not saved yet";

	const error_banner = (
		<Show when={error()}>
			<Banner tone="error" title="couldn't save the task">
				{error()}
			</Banner>
		</Show>
	);

	const request_status = <span data-request-state={requestState()}>{REQUEST_LABEL[requestState()]}</span>;

	const actions = (
		<Button
			variant="primary"
			id="save-button"
			loading={requestState() === "saving"}
			onClick={() => {
				run_task(saveTask(), { component: "task-editor", action: "save" });
			}}
		>
			{task?.task ? "save" : "create task"}
		</Button>
	);

	return (
		<EditorShell
			title={state.title}
			titleId="title"
			titleLabel="task title"
			titlePlaceholder="task title"
			onTitleInput={(title) => {
				setState({ title });
			}}
			fields={fields}
			status={status}
			statusAside={request_status}
			actions={actions}
			error={error_banner}
			data-testid="task-editor"
		>
			<Show when={task?.codebase_tasks}>
				{(code) => (
					<Section title="linked code" level={3}>
						<LinkedCode code={code()} />
					</Section>
				)}
			</Show>
			<Show when={history.length > 0}>
				<Collapsible trigger={`history · ${String(history.length)}`}>
					<HistoryTimeline actions={history} view="task" />
				</Collapsible>
			</Show>
		</EditorShell>
	);
};

const LinkedCode = ({ code }: { code: NonNullable<TaskWithDetails["codebase_tasks"]> }) => {
	const path = formatCodeLocation(code.file, code.line);
	const context = buildCodeContext(code.context);

	return (
		<div class="stack stack-sm">
			<div class="row row-sm text-sm">
				<span class="text-subtle">{code.type}</span>
				<code>{path}</code>
			</div>
			<Show when={context}>{(text) => <CodeBlock code={text()} copy={false} />}</Show>
		</div>
	);
};

export default function TaskEditor(props: Props) {
	return (
		<IslandBoundary component="TaskEditor">
			<TaskEditorContent {...props} />
		</IslandBoundary>
	);
}
