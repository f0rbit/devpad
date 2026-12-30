import IslandBoundary from "@/components/solid/pipelines/island-boundary";
import { AiProvenance, EditorShell, type EditorField } from "@devpad/core/ui";
import { getBrowserClient } from "@devpad/core/ui/client";
import type { ApiResultError } from "@devpad/api";
import {
	type HistoryAction,
	type Project,
	SUMMARY_MAX_WORDS,
	summary_over_limit,
	summary_violation,
	summary_word_count,
	type TagWithTypedColor,
	type TaskWithDetails,
	type UpsertTag,
} from "@devpad/schema";
import { Banner, Button, CodeBlock, Collapsible, Input, Section, SegmentedControl, Select, Textarea } from "@f0rbit/ui";
import ExternalLink from "lucide-solid/icons/external-link";
import Lock from "lucide-solid/icons/lock";
import Unlink from "lucide-solid/icons/unlink";
import { createSignal, For, onMount, Show, type JSX } from "solid-js";
import { createStore } from "solid-js/store";
import { GoalSelector } from "@/components/solid/goal-selector";
import HistoryTimeline from "@/components/solid/history-timeline";
import { ProjectSelector } from "@/components/solid/project-selector";
import { TagPicker } from "@/components/solid/tag-picker";
import { log } from "@/lib/pulse";
import { run_task } from "@/lib/run-task";
import { buildCodeContext, formatCodeLocation } from "@/utils/code-utils";
import { from_local_input, to_local_input } from "@/utils/datetime-input";
import { getProjectContext } from "@/utils/project-context";
import {
	PRIORITY_OPTIONS,
	PROGRESS_OPTIONS,
	type Priority,
	type Progress,
	VISIBILITY_OPTIONS,
	type Visibility,
	is_completion_locked,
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

/** The server message for a 409 github_owned (route body carries it beside `fields`/`url`). */
const save_error_message = (error: ApiResultError): string => {
	if (error.code === "github_owned") {
		const detail = error.details?.message;
		if (typeof detail === "string" && detail.length > 0) return detail;
	}
	return error.message;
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
		start_time: "",
		end_time: "",
		priority: task?.task.priority ?? "LOW",
		project_id: default_project_id ?? task?.task.project_id ?? getProjectContext()?.id ?? null,
		goal_id: default_goal_id ?? task?.task.goal_id ?? null,
	});
	const [currentTags, setCurrentTags] = createSignal(current_tags);
	const [requestState, setRequestState] = createSignal<RequestState>("idle");
	const [error, setError] = createSignal<string | null>(null);

	// Filled after mount: the server's timezone is not the reader's.
	onMount(() => {
		setState({
			start_time: to_local_input(task?.task.start_time ?? null),
			end_time: to_local_input(task?.task.end_time ?? null),
		});
	});

	const project_disabled = () => !!(task?.task.project_id && task.codebase_tasks) || !!default_project_id;

	const issue = () => task?.issue ?? null;
	const locked_fields_list = () => task?.locked_fields ?? [];
	const title_locked = () => locked_fields_list().includes("title");
	const description_locked = () => locked_fields_list().includes("description");
	const completion_locked = () => is_completion_locked(task);
	const completed_mirror = () => completion_locked() && state.progress === "COMPLETED";
	const detached = () => issue()?.detached === true;

	const summary_over = () => summary_over_limit(state.summary ?? "");
	const summary_hint = () => {
		const count = `${String(summary_word_count(state.summary ?? ""))}/${String(SUMMARY_MAX_WORDS)} words`;
		return summary_over() ? `${count}. move the detail to description.` : count;
	};

	const saveTask = async () => {
		const summary_error = summary_violation(state.summary, task?.task.summary);
		if (summary_error) {
			setError(summary_error);
			setRequestState("error");
			return;
		}

		setRequestState("saving");
		setError(null);

		// Locked fields are github-owned (AD-6): send them exactly as loaded —
		// no `"" → null` normalisation — so the server sees no change and
		// `owned_field_violations` has nothing to flag.
		const result = await getBrowserClient().tasks.upsert({
			id: task?.task.id ?? null,
			title: title_locked() ? (task?.task.title ?? state.title) : state.title,
			summary: state.summary === "" ? null : state.summary,
			description: description_locked()
				? (task?.task.description ?? null)
				: state.description === ""
					? null
					: state.description,
			progress: state.progress,
			visibility: state.visibility,
			start_time: from_local_input(state.start_time, task?.task.start_time ?? null),
			end_time: from_local_input(state.end_time, task?.task.end_time ?? null),
			priority: state.priority,
			owner_id: user_id,
			project_id: state.project_id,
			goal_id: state.goal_id,
			tags: currentTags(),
		});

		if (!result.ok) {
			log.error("Error saving task", undefined, { error: result.error });
			setError(save_error_message(result.error));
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

	// D3-A: a locked task's progress control — todo · doing live, `done` locked
	// with the lock glyph (open and released mirrors both; completion never
	// comes from this editor). A function, never an eager const: JSX built but
	// not rendered during SSR leaves hydration keys with no DOM node, and the
	// island then throws "e is not a function" on the client.
	const build_locked_status_items = () => [
		{ value: "UNSTARTED", label: "todo", disabled: completed_mirror() },
		{ value: "IN_PROGRESS", label: "doing", disabled: completed_mirror() },
		{
			value: "COMPLETED",
			disabled: true,
			label: (
				<span class="row row-sm">
					<Lock size={12} />
					done
				</span>
			),
		},
	];

	const status_caption = (): JSX.Element | null => {
		const i = issue();
		if (!i || completed_mirror()) return null;
		if (i.state === "closed" && i.complete_on === "released") {
			return (
				<span class="task-status-caption" data-testid="task-status-caption">
					{`#${String(i.number)} is closed. this completes on the next ${i.repo} release.`}
				</span>
			);
		}
		const ref = `#${String(i.number)}`;
		return (
			<span class="task-status-caption" data-testid="task-status-caption">
				{`done comes from github: close ${ref}, or merge a PR with "Fixes ${ref}". `}
				<a href={i.url} target="_blank" rel="noreferrer">
					open issue <ExternalLink size={12} />
				</a>
			</span>
		);
	};

	const status_field: EditorField = completion_locked()
		? {
				label: "progress",
				id: "status-locked",
				wide: true,
				control: (
					<div class="stack stack-sm">
						<SegmentedControl
							label="progress"
							size="sm"
							data-testid="task-status-locked"
							value={state.progress}
							items={build_locked_status_items()}
							onChange={(value) => {
								setState({ progress: value as Progress });
							}}
						/>
						{status_caption()}
					</div>
				),
			}
		: {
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
						<For each={PROGRESS_OPTIONS}>{(option) => <option value={option.value}>{option.label}</option>}</For>
					</Select>
				),
			};

	const fields: EditorField[] = [
		status_field,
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
					<For each={PRIORITY_OPTIONS}>{(option) => <option value={option.value}>{option.label}</option>}</For>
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
					value={state.end_time}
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
					value={state.start_time}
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
					<For each={VISIBILITY_OPTIONS}>{(option) => <option value={option.value}>{option.label}</option>}</For>
				</Select>
			),
		},
		{
			label: "summary",
			id: "summary",
			wide: true,
			control: (
				<div class="stack stack-sm">
					<Input
						id="summary"
						placeholder="one line on what this is"
						value={state.summary ?? ""}
						error={summary_over()}
						aria-describedby="summary-words"
						onInput={(e) => {
							setState({ summary: e.currentTarget.value });
						}}
					/>
					<span
						id="summary-words"
						classList={{ "text-xs": true, "text-faint": !summary_over(), "form-error": summary_over() }}
						data-testid="summary-words"
					>
						{summary_hint()}
					</span>
				</div>
			),
		},
		{
			label: "description",
			id: description_locked() ? undefined : "description",
			wide: true,
			note: description_locked() ? (
				<>
					<Lock size={12} />
					from github
				</>
			) : undefined,
			control: description_locked() ? (
				<div class="task-locked-body" data-testid="task-locked-description">
					<Show when={task?.task.description} fallback={<span class="text-faint">no description on github</span>}>
						{(text) => text()}
					</Show>
				</div>
			) : (
				<Textarea
					id="description"
					rows={4}
					value={state.description ?? ""}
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

	const status = task?.task ? (
		<>
			{`updated ${formatRelativeTime(new Date(task.task.updated_at))} `}
			<AiProvenance created_by={task.task.created_by} modified_by={task.task.modified_by} />
		</>
	) : (
		"new task · not saved yet"
	);

	// D2-A, detached: the mirror's repo left the app — fields are editable again,
	// with a one-line muted note in the editor header explaining why (testid
	// `task-detached-note`); the issue ref stays a real link.
	const detached_note = (
		<Show when={detached()}>
			<span class="editor-shell-note" data-testid="task-detached-note">
				<Unlink size={14} aria-hidden="true" />
				<a href={issue()?.url ?? "#"} target="_blank" rel="noreferrer" data-testid="task-detached-issue-link">
					{`${issue()?.repo ?? ""}#${String(issue()?.number ?? "")}`}
				</a>
				{
					" is no longer synced (the repo left the app) — title and description are yours to edit; the issue link stays."
				}
			</span>
		</Show>
	);

	// D2-A, locked title: no input; a lock + "from repo#n · edit on github" line beside it.
	const title_locked_shown = title_locked() && issue() !== null;
	const title_locked_note = title_locked_shown ? (
		<>
			<Lock size={12} />
			{`from ${issue()?.repo ?? ""}#${String(issue()?.number ?? "")} · `}
			<a href={issue()?.url ?? "#"} target="_blank" rel="noreferrer" data-testid="task-locked-edit-link">
				edit on github <ExternalLink size={12} />
			</a>
		</>
	) : undefined;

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
			titleId={title_locked_shown ? undefined : "title"}
			titleTestId={title_locked_shown ? "task-locked-title" : undefined}
			titleLocked={title_locked_note}
			titleLabel="task title"
			titlePlaceholder="task title"
			onTitleInput={(title) => {
				setState({ title });
			}}
			note={detached_note}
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
