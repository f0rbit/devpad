import IslandBoundary from "@/components/solid/pipelines/island-boundary";
import { getBrowserClient } from "@devpad/core/ui/client";
import type {
	Project,
	Task,
	TaskWithDetails as TaskType,
	TaskView,
	UpsertTag,
	UpstreamBlocker,
	TagWithTypedColor as UserTag,
} from "@devpad/schema";
import { Button, Empty, Input, Popover, SegmentedControl, Select } from "@f0rbit/ui";
import LayoutGrid from "lucide-solid/icons/layout-grid";
import LayoutList from "lucide-solid/icons/layout-list";
import SlidersHorizontal from "lucide-solid/icons/sliders-horizontal";
import { type Accessor, createMemo, createSignal, For, Show } from "solid-js";
import { ProjectSelector } from "@/components/solid/project-selector";
import { TagSelect } from "@/components/solid/tag-picker";
import { log } from "@/lib/pulse";
import { run_task } from "@/lib/run-task";
import { getProjectContext } from "@/utils/project-context";
import { project_list_href } from "@/utils/project-view";
import { type EmptyReason, list_tail, list_tasks, SORT_OPTIONS, type SortOption } from "@/utils/task-list";
import { TaskCard } from "./task-card";
import { TaskQuickAdd } from "./task-quick-add";

export type { SortOption };

/** A list that belongs to one project: no project filter or names, and the session's project context is ignored. */
export type ProjectScope = {
	id: string;
	slug: string;
	repo_owner: string | null;
	upstream: Partial<Record<string, UpstreamBlocker[]>>;
	/** Server-side user-agent check: phones lead with quick add. */
	phone: boolean;
};

type Props = {
	tasks: TaskType[];
	defaultOption: SortOption;
	project_map: Record<string, Project>;
	tags: UserTag[];
	user_id: string;
	defaultView: TaskView | null;
	quick_add?: {
		project_id: string;
		user_id: string;
	};
	scope?: ProjectScope;
};

export function TaskSorter(props: Props) {
	return (
		<IslandBoundary component="TaskSorter">
			<TaskSorterContent {...props} />
		</IslandBoundary>
	);
}

function TaskSorterContent({
	tasks: defaultTasks,
	defaultOption,
	project_map,
	tags,
	user_id,
	defaultView,
	quick_add,
	scope,
}: Props) {
	const [tasks, setTasks] = createSignal<TaskType[]>(defaultTasks);
	const [selectedOption, setSelectedOption] = createSignal<SortOption>(defaultOption);
	const [search, setSearch] = createSignal("");
	const [project, setProject] = createSignal<string | null>(scope ? null : (getProjectContext()?.id ?? null));
	const [tag, setTag] = createSignal<string | null>(null);
	const [view, setView] = createSignal<TaskView>(defaultView ?? "list");
	let quick_input: HTMLInputElement | undefined;

	// A memo, not an effect: effects don't run on the server, which would render an empty list.
	const listing = createMemo(() =>
		list_tasks(tasks(), { sort: selectedOption(), search: search(), project: project(), tag: tag() }),
	);
	const visible = () => listing().tasks;

	async function selectView(next_view: TaskView) {
		setView(next_view);

		try {
			const apiClient = getBrowserClient();
			const result = await apiClient.user.preferences({
				id: user_id,
				task_view: next_view,
			});
			if (!result.ok) {
				log.error("Failed to update user view", undefined, { error: result.error });
			}
		} catch (error) {
			log.error("Failed to update user view", error);
		}
	}

	const update = (task_id: string, data: Partial<Task>) => {
		setTasks((prev) => prev.map((t) => (t.task.id === task_id ? { ...t, task: { ...t.task, ...data } } : t)));
	};

	const clear_filters = () => {
		setSearch("");
		setTag(null);
		setProject(null);
	};

	const show_projects = !scope && Object.keys(project_map).length > 1;
	const add_target = scope ? { project_id: scope.id, user_id } : quick_add;
	const tag_title = () => tags.find((t) => t.id === tag())?.title ?? "any tag";

	/** Sort, project and tag: inline on wide screens, in a Popover on phones. `suffix` keeps ids unique. */
	const filters = (suffix: string) => (
		<>
			<Select
				id={`task-sort${suffix}`}
				aria-label="sort tasks by"
				value={selectedOption()}
				onChange={(e) => setSelectedOption(e.currentTarget.value as SortOption)}
			>
				{SORT_OPTIONS.map((option) => (
					<option value={option}>{option}</option>
				))}
			</Select>
			{show_projects && (
				<ProjectSelector
					id={`task-filter-project${suffix}`}
					placeholder="all projects"
					project_map={project_map}
					default_id={project()}
					callback={(project_id) => setProject(project_id)}
					disabled={false}
				/>
			)}
			<TagSelect
				id={`task-filter-tag${suffix}`}
				tags={tags}
				value={tag() ?? ""}
				onSelect={(selected_tag) => setTag(selected_tag?.id ?? null)}
			/>
		</>
	);

	const view_items = [
		{ value: "list", label: <LayoutList size={16} aria-hidden="true" />, attrs: { "aria-label": "list view" } },
		{ value: "grid", label: <LayoutGrid size={16} aria-hidden="true" />, attrs: { "aria-label": "grid view" } },
	];

	const quick = () =>
		add_target && (
			<TaskQuickAdd
				project_id={add_target.project_id}
				user_id={add_target.user_id}
				input_ref={(el) => (quick_input = el)}
				onCreated={(task) => setTasks((prev) => [task, ...prev])}
			/>
		);

	const toolbar = () => (
		<div class="task-filters" data-testid="task-filters">
			<Input
				type="search"
				class="task-filters-search"
				aria-label="search tasks"
				placeholder="search tasks"
				value={search()}
				onInput={(e) => setSearch(e.currentTarget.value)}
			/>
			<div class="task-filters-inline">{filters("")}</div>
			<div class="task-filters-popover">
				<Popover
					label="task filters"
					placement="bottom-end"
					trigger={(trigger) => (
						<Button variant="secondary" {...trigger}>
							<SlidersHorizontal size={16} /> filters
						</Button>
					)}
				>
					<div class="stack stack-sm task-filters-panel">{filters("-mobile")}</div>
				</Popover>
			</div>
			<SegmentedControl
				label="task view"
				size="sm"
				value={view()}
				items={view_items}
				onChange={(next) => {
					run_task(selectView(next as TaskView), { component: "task-sorter" });
				}}
			/>
			{scope && (
				<span class="task-filters-summary">
					{selectedOption()} · {tag_title()}
				</span>
			)}
		</div>
	);

	const items = () => <TaskItems tasks={visible} layout={view} props={{ project_map, tags, update, scope }} />;

	return (
		<div class="stack stack-lg">
			{scope?.phone && quick()}
			{toolbar()}
			{!scope?.phone && quick()}
			{scope ? (
				<div class="stack stack-sm">
					<div class="row row-between task-group-row">
						<span class="task-list-note task-group-caption">
							{selectedOption()} · {scope.slug}
						</span>
						<a href={project_list_href(scope.slug, "parent")} class="btn btn-ghost btn-sm">
							group by parent
						</a>
					</div>
					{items()}
					<Show when={listing().empty}>
						{(reason) => (
							<EmptyList
								reason={reason()}
								add={() => {
									quick_input?.focus();
								}}
								clear={clear_filters}
								recent={() => setSelectedOption("recent")}
							/>
						)}
					</Show>
					<Show when={visible().length > 0}>
						<p class="task-list-note" data-testid="task-list-tail">
							{list_tail(listing())}
						</p>
					</Show>
				</div>
			) : (
				items()
			)}
		</div>
	);
}

type EmptyListProps = { reason: EmptyReason; add: () => void; clear: () => void; recent: () => void };

const EMPTY_STATES: Record<EmptyReason, { title: string; label: string; action: "add" | "clear" | "recent" }> = {
	"no-tasks": { title: "no tasks yet", label: "add task", action: "add" },
	"no-match": { title: "no matching tasks", label: "clear filters", action: "clear" },
	"all-completed": { title: "no open tasks", label: "show recent", action: "recent" },
};

function EmptyList(props: EmptyListProps) {
	const state = () => EMPTY_STATES[props.reason];
	return (
		<Empty size="sm" title={state().title} data-testid="task-list-empty">
			<Button
				variant="secondary"
				size="sm"
				onClick={() => {
					props[state().action]();
				}}
			>
				{state().label}
			</Button>
		</Empty>
	);
}

type ItemsProps = {
	tasks: Accessor<TaskType[]>;
	layout: Accessor<TaskView>;
	props: {
		project_map: Record<string, Project>;
		tags: UpsertTag[];
		update: (task_id: string, data: Partial<Task>) => void;
		scope: ProjectScope | undefined;
	};
};

function TaskItems({ tasks, layout, props }: ItemsProps) {
	const { project_map, tags, update, scope } = props;
	const draw_project = !scope && Object.keys(project_map).length > 1;

	// Keyed: a card reads its view once, so switching layout rebuilds the cards.
	return (
		<Show when={layout()} keyed>
			{(current) => (
				<ul class={current === "list" ? "stack stack-sm task-list" : "task-grid"}>
					<For each={tasks()}>
						{(task) => (
							<li>
								<TaskCard
									task={task}
									project={task.task.project_id ? (project_map[task.task.project_id] ?? null) : null}
									user_tags={tags}
									view={current}
									update={update}
									draw_project={draw_project}
									in_project={
										scope
											? { slug: scope.slug, repo_owner: scope.repo_owner, upstream: scope.upstream[task.task.id] ?? [] }
											: undefined
									}
								/>
							</li>
						)}
					</For>
				</ul>
			)}
		</Show>
	);
}
