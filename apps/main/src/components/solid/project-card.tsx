import { AiProvenance, StatusBadge } from "@devpad/core/ui";
import type { PipelineRun, Project } from "@devpad/schema";
import { Badge, ProgressRing } from "@f0rbit/ui";
import Lock from "lucide-solid/icons/lock";
import { Show } from "solid-js";
import GithubIcon from "@/components/solid/github-icon";
import { formatRelativeTime } from "@/utils/time-utils";

export type PipelineStatus = {
	package_id: string;
	package_name: string;
	latest_run: PipelineRun | null;
	/** Runs needing a human, from the same helper as the pipeline tab badge. */
	needs_human_count: number;
};

export type TaskCounts = {
	done: number;
	total: number;
};

type Props = {
	project: Project;
	pipeline_status?: PipelineStatus;
	task_counts?: TaskCounts;
};

const GITHUB_REPO = /github\.com[/:]([^/]+\/[^/.]+)/;

/** `https://github.com/f0rbit/devpad(.git)` → `f0rbit/devpad`; anything else is shown as-is. */
export const repo_slug = (url: string): string => GITHUB_REPO.exec(url)?.[1] ?? url;

const updated_label = (updated_at: string): string => {
	const at = new Date(updated_at);
	return Number.isNaN(at.getTime()) ? "" : `updated ${formatRelativeTime(at)}`;
};

const tasks_label = (counts: TaskCounts): string =>
	counts.total === 0 ? "no tasks" : `${String(counts.done)} / ${String(counts.total)} tasks`;

/**
 * The house card (border-first, hairline footer): title + project status, a
 * two-line description, then a sub line with task progress and the pipeline's
 * latest run (`RUN_STATUS`), and a footer with visibility, age and repo.
 * The sub line always renders so footers line up across a grid row.
 */
export const ProjectCard = (props: Props) => {
	const project = () => props.project;
	const counts = () => props.task_counts ?? { done: 0, total: 0 };

	return (
		<a
			href={`/project/${project().project_id}`}
			class="card card-outline card-interactive project-card"
			data-testid="project-card"
		>
			<div class="row row-between project-card-head">
				<span class="row row-sm project-card-title">
					<span class="card-title truncate">{project().name}</span>
					<AiProvenance created_by={project().created_by} modified_by={project().modified_by} />
				</span>
				<StatusBadge kind="project" value={project().status} size="sm" />
			</div>
			<Show when={project().description}>
				<p class="card-description project-card-desc">{project().description}</p>
			</Show>

			<div class="project-card-bottom">
				<div class="row row-sm project-card-sub">
					<ProgressRing
						value={counts().done}
						max={Math.max(counts().total, 1)}
						size={14}
						label={tasks_label(counts())}
					/>
					<span>{tasks_label(counts())}</span>
					<Show when={props.pipeline_status}>{(status) => <PipelineLine status={status()} />}</Show>
				</div>
				<div class="card-footer">
					<span class="row row-sm">
						<Show when={project().visibility === "PRIVATE"}>
							<Lock size={12} aria-hidden />
						</Show>
						<span>{project().visibility.toLowerCase()}</span>
						<span aria-hidden>·</span>
						<span class="text-faint">{updated_label(project().updated_at)}</span>
					</span>
					<Show when={project().repo_url}>
						{(url) => (
							<span class="row row-sm text-faint project-card-repo" title="GitHub repository">
								<GithubIcon size={12} />
								<span class="truncate">{repo_slug(url())}</span>
							</span>
						)}
					</Show>
				</div>
			</div>
		</a>
	);
};

function PipelineLine(props: { status: PipelineStatus }) {
	const run = () => props.status.latest_run;
	const finished = () => {
		const at = run()?.finished_at;
		return at ? formatRelativeTime(new Date(at)) : null;
	};

	return (
		<>
			<span aria-hidden>·</span>
			<Show when={run()} fallback={<span class="text-faint">no deploys yet</span>}>
				{(latest) => (
					<span class="row row-sm" data-testid="project-card-pipeline">
						<span class="text-faint">last deploy</span>
						<StatusBadge kind="run" value={latest().status} size="sm" />
						<Show when={finished()}>{(age) => <span class="text-faint">{age()}</span>}</Show>
					</span>
				)}
			</Show>
			<Show when={props.status.needs_human_count > 0}>
				<span class="row row-sm">
					<span aria-hidden>·</span>
					<Badge size="sm" variant="warning" data-testid="project-card-needs-human">
						{`${String(props.status.needs_human_count)} awaiting`}
					</Badge>
				</span>
			</Show>
		</>
	);
}
