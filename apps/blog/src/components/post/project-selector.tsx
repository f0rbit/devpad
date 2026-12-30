import { getBrowserClient } from "@devpad/core/ui/client";
import { Button, MultiSelect, type MultiSelectOption, Tooltip } from "@f0rbit/ui";
import { createResource, createSignal, For, Show } from "solid-js";
import { unwrap } from "@/lib/client";
import { run_task } from "@/lib/run-task";

type Project = {
	id: string;
	project_id: string;
	name: string;
	description: string | null;
	icon_url?: string | null;
};

type ProjectSelectorProps = {
	selectedIds: string[];
	onChange: (ids: string[]) => void;
	initialProjects?: Project[];
};

const fetchProjects = async (): Promise<Project[]> => {
	if (typeof window === "undefined") return [];
	const result = await getBrowserClient().projects.list();
	if (!result.ok) return [];
	return result.value;
};

const IconRefresh = () => (
	<svg
		xmlns="http://www.w3.org/2000/svg"
		width={16}
		height={16}
		viewBox="0 0 24 24"
		fill="none"
		stroke="currentColor"
		stroke-width="2"
		stroke-linecap="round"
		stroke-linejoin="round"
		aria-hidden="true"
	>
		<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" />
		<path d="M21 3v5h-5" />
		<path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" />
		<path d="M8 16H3v5" />
	</svg>
);

const ProjectSelector = (props: ProjectSelectorProps) => {
	const [fetchTrigger, setFetchTrigger] = createSignal(0);

	const [projects] = createResource(
		() => {
			const trigger = fetchTrigger();
			if (trigger === 0 && props.initialProjects && props.initialProjects.length > 0) {
				return null;
			}
			return trigger;
		},
		fetchProjects,
		{ initialValue: props.initialProjects ?? [] },
	);

	const [refreshing, setRefreshing] = createSignal(false);

	const options = (): MultiSelectOption<string>[] =>
		projects().map((p) => ({
			value: p.id,
			label: p.name,
			description: p.description ?? undefined,
		}));

	const selectedProjects = () => {
		const all = projects();
		const ids = new Set(props.selectedIds);
		return all.filter((p) => ids.has(p.id));
	};

	const handleRefresh = async () => {
		setRefreshing(true);
		try {
			unwrap(await getBrowserClient().projects.list());
			setFetchTrigger((n) => n + 1);
		} catch (e) {
			console.error("[ProjectSelector] Failed to refresh projects:", e);
		} finally {
			setRefreshing(false);
		}
	};

	return (
		<div class="stack stack-sm">
			<div class="row">
				<MultiSelect
					class="text-sm"
					options={options()}
					value={props.selectedIds}
					onChange={props.onChange}
					placeholder="no projects linked"
					addLabel="add project"
					doneLabel="done"
					emptyMessage="no more projects to add"
				/>
				<Tooltip content="refresh projects">
					<Button
						variant="ghost"
						size="sm"
						icon
						label="refresh projects"
						loading={refreshing()}
						onClick={() => {
							run_task(handleRefresh(), { component: "project-selector", action: "refresh" });
						}}
					>
						<IconRefresh />
					</Button>
				</Tooltip>
			</div>
			<Show when={selectedProjects().length > 0}>
				<div class="cluster">
					<For each={selectedProjects()}>
						{(p) => (
							<a
								href={`https://devpad.tools/project/${encodeURIComponent(p.project_id)}`}
								target="_blank"
								rel="noopener noreferrer"
								class="text-xs text-faint"
							>
								{p.name} ↗
							</a>
						)}
					</For>
				</div>
			</Show>
		</div>
	);
};

export default ProjectSelector;
