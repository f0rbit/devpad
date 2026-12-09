import IslandBoundary from "@/components/solid/pipelines/island-boundary";
import { getBrowserClient } from "@devpad/core/ui/client";
import type {
	Project,
	Task,
	TaskWithDetails as TaskType,
	TaskView,
	UpsertTag,
	TagWithTypedColor as UserTag,
} from "@devpad/schema";
import { Button, Input, Popover, SegmentedControl, Select } from "@f0rbit/ui";
import LayoutGrid from "lucide-solid/icons/layout-grid";
import LayoutList from "lucide-solid/icons/layout-list";
import SlidersHorizontal from "lucide-solid/icons/sliders-horizontal";
import { type Accessor, createEffect, createSignal, For } from "solid-js";
import { ProjectSelector } from "@/components/solid/project-selector";
import { TagSelect } from "@/components/solid/tag-picker";
import { log } from "@/lib/pulse";
import { run_task } from "@/lib/run-task";
import { getProjectContext } from "@/utils/project-context";
import { TaskCard } from "./task-card";
import { TaskQuickAdd } from "./task-quick-add";

const options = ["upcoming", "recent", "priority", "progress"] as const;

export type SortOption = (typeof options)[number];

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
};

// task sorting functions

const last_updated = (a: TaskType, b: TaskType) => {
	return new Date(b.task.updated_at).getTime() - new Date(a.task.updated_at).getTime();
};

const by_priority = (a: TaskType, b: TaskType) => {
	const priority_map = { LOW: 0, MEDIUM: 1, HIGH: 2 };
	return priority_map[b.task.priority] - priority_map[a.task.priority];
};

const by_progress = (a: TaskType, b: TaskType) => {
	const progress_map = { UNSTARTED: 0, IN_PROGRESS: 1, COMPLETED: 2 };
	return progress_map[b.task.progress] - progress_map[a.task.progress];
};

const by_due_date = (a: TaskType, b: TaskType) => {
	if (a.task.end_time == null && b.task.end_time == null) return 0;
	if (a.task.end_time == null) return 1;
	if (b.task.end_time == null) return -1;
	return new Date(a.task.end_time).getTime() - new Date(b.task.end_time).getTime();
};

// SolidJS component to render <Task />
// takes list of Tasks, a default selected option, and project_map array as props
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
}: Props) {
	const [tasks, setTasks] = createSignal<TaskType[]>(defaultTasks);
	const [selectedOption, setSelectedOption] = createSignal<SortOption>(defaultOption);
	const [sortedTasks, setSortedTasks] = createSignal<TaskType[]>([]);
	const [search, setSearch] = createSignal("");
	const [project, setProject] = createSignal<string | null>(getProjectContext()?.id ?? null);
	const [tag, setTag] = createSignal<string | null>(null); // id of selected tag
	const [goal] = createSignal<string | null>(null); // id of selected goal
	const [view, setView] = createSignal<TaskView>(defaultView ?? "list");

	// sort tasks based on selected option
	createEffect(() => {
		// filter out 'archived' and 'deleted' tasks
		let filtered = tasks().filter((task) => {
			return (
				task.task.visibility !== "ARCHIVED" && task.task.visibility !== "DELETED" && task.task.visibility !== "HIDDEN"
			);
		});

		const search_term = search();
		if (search_term.length > 0) {
			filtered = filtered.filter((task) => {
				return task.task.title.toLowerCase().includes(search_term.toLowerCase());
			});
		}

		const search_project = project();
		if (search_project != null && search_project !== "") {
			filtered = filtered.filter((task) => task.task.project_id === search_project);
		}

		const search_tag = tag();
		if (search_tag != null && search_tag !== "") {
			filtered = filtered.filter((task) => task.tags.some((tag_id) => tag_id === search_tag));
		}

		const search_goal = goal();
		if (search_goal != null && search_goal !== "") {
			filtered = filtered.filter((task) => task.task.goal_id === search_goal);
		}

		if (selectedOption() === "upcoming") {
			filtered = filtered.filter((task) => task.task.progress !== "COMPLETED");
		}

		const sorted = filtered.toSorted((a, b) => {
			if (selectedOption() === "recent") {
				return last_updated(a, b);
			} else if (selectedOption() === "priority") {
				return by_priority(a, b);
			} else if (selectedOption() === "progress") {
				return by_progress(a, b);
			} else if (selectedOption() === "upcoming") {
				// at the top should be tasks that are set as "IN_PROGRESS"
				// within those, they should be sorted by priority & then due date
				// for those that are not in progress, they should be sorted by priority & then due date
				// for those that have the same due date, they should be sorted by updated_at
				const progress = by_progress(a, b);
				if (progress !== 0) return progress;
				const priority = by_priority(a, b);
				if (priority !== 0) return priority;
				const due_date = by_due_date(a, b);
				if (due_date !== 0) return due_date;
				return last_updated(a, b);
			}

			return a.task.id < b.task.id ? -1 : 1;
		});
		setSortedTasks(sorted);
	}, [tasks]);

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
		// replace the task with the updated task
		const new_tasks = tasks().map((t) => {
			if (t.task.id === task_id) {
				return { ...t, task: { ...t.task, ...data } };
			}
			return t;
		});
		setTasks(new_tasks);
	};

	const show_projects = Object.keys(project_map).length > 1;

	/** Sort, project and tag: inline on wide screens, in a Popover on phones. `suffix` keeps ids unique. */
	const filters = (suffix: string) => (
		<>
			<Select
				id={`task-sort${suffix}`}
				aria-label="sort tasks by"
				value={selectedOption()}
				onChange={(e) => setSelectedOption(e.currentTarget.value as SortOption)}
			>
				{options.map((option) => (
					<option value={option} selected={option === selectedOption()}>
						{option}
					</option>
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
				onSelect={(selected_tag) => setTag(selected_tag?.id ?? null)}
			/>
		</>
	);

	const view_items = [
		{ value: "list", label: <LayoutList size={16} aria-hidden="true" />, attrs: { "aria-label": "list view" } },
		{ value: "grid", label: <LayoutGrid size={16} aria-hidden="true" />, attrs: { "aria-label": "grid view" } },
	];

	return (
		<div class="stack stack-lg">
			{quick_add && (
				<TaskQuickAdd
					project_id={quick_add.project_id}
					user_id={quick_add.user_id}
					onCreated={(task) => setTasks((prev) => [task, ...prev])}
				/>
			)}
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
			</div>
			{view() === "list" ? (
				<ListView tasks={sortedTasks} project_map={project_map} user_tags={tags} update={update} />
			) : (
				<GridView tasks={sortedTasks} project_map={project_map} user_tags={tags} update={update} />
			)}
		</div>
	);
}

type ListProps = {
	tasks: Accessor<Props["tasks"]>;
	project_map: Props["project_map"];
	user_tags: UpsertTag[];
	update: (task_id: string, data: Partial<Task>) => void;
};

function ListView({ tasks, project_map, user_tags, update }: ListProps) {
	return (
		<ul class="stack stack-sm task-list">
			<For each={tasks()}>
				{(task) => {
					let project = null;
					if (task.task.project_id) project = project_map[task.task.project_id];
					return (
						<li>
							<TaskCard
								task={task}
								project={project}
								user_tags={user_tags}
								view="list"
								update={update}
								draw_project={Object.keys(project_map).length > 1}
							/>
						</li>
					);
				}}
			</For>
		</ul>
	);
}

function GridView({ tasks, project_map, user_tags, update }: ListProps) {
	return (
		<ul class="task-grid">
			<For each={tasks()}>
				{(task) => {
					let project = null;
					if (task.task.project_id) project = project_map[task.task.project_id];
					return (
						<li>
							<TaskCard
								task={task}
								project={project}
								user_tags={user_tags}
								view="grid"
								update={update}
								draw_project={Object.keys(project_map).length > 1}
							/>
						</li>
					);
				}}
			</For>
		</ul>
	);
}
