import IslandBoundary from "@/components/solid/pipelines/island-boundary";
import type { Project } from "@devpad/schema";
import { Empty } from "@f0rbit/ui";
import { For, Show } from "solid-js";
import { ProjectCard, type PipelineStatus, type TaskCounts } from "./project-card";

type Props = {
	projects: Project[];
	pipeline_status_map?: Map<string, PipelineStatus>;
	task_counts?: Record<string, TaskCounts>;
};

const byUpdatedAt = (a: Project, b: Project) => new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime();

const isNotDeleted = (project: Project) => project.visibility !== "DELETED";

export function ProjectCardGrid(props: Props) {
	return (
		<IslandBoundary component="ProjectCardGrid">
			<ProjectCardGridContent {...props} />
		</IslandBoundary>
	);
}

function ProjectCardGridContent(props: Props) {
	const sorted_projects = () => props.projects.filter(isNotDeleted).toSorted(byUpdatedAt);

	return (
		<Show
			when={sorted_projects().length > 0}
			fallback={
				<Empty
					title="no projects yet"
					description="Create a project, or import one from a GitHub repository."
					data-testid="project-list-empty"
				/>
			}
		>
			<ul class="project-card-grid">
				<For each={sorted_projects()}>
					{(project) => (
						<li>
							<ProjectCard
								project={project}
								pipeline_status={props.pipeline_status_map?.get(project.id)}
								task_counts={props.task_counts?.[project.id]}
							/>
						</li>
					)}
				</For>
			</ul>
		</Show>
	);
}
