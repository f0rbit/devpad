import IslandBoundary from "@/components/solid/pipelines/island-boundary";
import { getBrowserClient } from "@devpad/core/ui/client";
import type { Project, UpsertProject } from "@devpad/schema";
import { Banner, Button, Fieldset, FormField, Input, Select } from "@f0rbit/ui";
import { createSignal, For, Show } from "solid-js";
import { createStore } from "solid-js/store";
import { create_scanning, ScanningFieldset, type ScanningProps } from "@/components/solid/config-editor";
import GithubRepoPicker, { type GithubSettingsData } from "@/components/solid/github-repo-picker";
import { log } from "@/lib/pulse";
import { run_task } from "@/lib/run-task";

type ProjectStatus = NonNullable<UpsertProject["status"]>;
type ProjectVisibility = NonNullable<UpsertProject["visibility"]>;

const STATUS_OPTIONS: { value: ProjectStatus; label: string }[] = [
	{ value: "DEVELOPMENT", label: "development" },
	{ value: "RELEASED", label: "released" },
	{ value: "STOPPED", label: "stopped" },
	{ value: "LIVE", label: "live" },
	{ value: "FINISHED", label: "finished" },
	{ value: "PAUSED", label: "paused" },
	{ value: "ABANDONED", label: "abandoned" },
];

const VISIBILITY_OPTIONS: { value: ProjectVisibility; label: string }[] = [
	{ value: "PRIVATE", label: "private" },
	{ value: "PUBLIC", label: "public" },
	{ value: "HIDDEN", label: "hidden" },
	{ value: "ARCHIVED", label: "archived" },
	{ value: "DRAFT", label: "draft" },
	{ value: "DELETED", label: "deleted" },
];

export type ImportRepo = {
	name: string;
	id: number | null;
	description: string | null;
	html_url: string | null;
	private: boolean;
};
export type ImportState = "ok" | "unlinked" | "unavailable";

export type ProjectSettingsProps = {
	/** Create mode: repos the importer offers. */
	repos?: ImportRepo[];
	import_state?: ImportState;
	/** `null` creates a project. */
	project: Project | null;
	owner_id: string | null;
	/** Scanner settings; edit mode only. */
	scanning?: ScanningProps;
	/** Edit mode: the github app data behind the repo picker; `null`/absent falls back to the free-text URL input. */
	github?: GithubSettingsData | null;
};

export default function ProjectSettings(props: ProjectSettingsProps) {
	return (
		<IslandBoundary component="ProjectSettings">
			<ProjectSettingsContent {...props} />
		</IslandBoundary>
	);
}

const text = (value: string): string | null => (value.trim() === "" ? null : value.trim());

function ProjectSettingsContent({
	project,
	owner_id,
	scanning: scanning_props,
	repos = [],
	import_state,
	github = null,
}: ProjectSettingsProps) {
	const mode = project ? "edit" : "create";
	const [fields, setFields] = createStore({
		project_id: project?.project_id ?? "",
		name: project?.name ?? "",
		status: project?.status ?? "DEVELOPMENT",
		visibility: project?.visibility ?? "PRIVATE",
		description: project?.description ?? "",
		icon_url: project?.icon_url ?? "",
		link_text: project?.link_text ?? "",
		link_url: project?.link_url ?? "",
		repo_url: project?.repo_url ?? "",
		repo_id: project?.repo_id ?? null,
	});
	const [imported, setImported] = createSignal<ImportRepo | null>(null);
	const [importer, setImporter] = createSignal("");
	const initial = JSON.stringify(fields);
	const project_dirty = () => JSON.stringify(fields) !== initial;

	const scanning = scanning_props ? create_scanning(scanning_props) : null;
	const dirty = () => project_dirty() || (scanning?.dirty() ?? false);

	const [saving, setSaving] = createSignal(false);
	const [error, setError] = createSignal<string | null>(null);
	const [id_error, setIdError] = createSignal<string | undefined>(undefined);
	const [scan_busy, setScanBusy] = createSignal(false);
	const [scan_message, setScanMessage] = createSignal<string | null>(null);
	const [scan_failed, setScanFailed] = createSignal(false);

	const client = getBrowserClient();

	const upsert_body = (): UpsertProject => ({
		id: project?.id ?? null,
		project_id: fields.project_id.trim(),
		status: fields.status,
		name: text(fields.name) ?? fields.project_id.trim(),
		icon_url: text(fields.icon_url),
		description: text(fields.description),
		link_text: text(fields.link_text),
		link_url: text(fields.link_url),
		repo_url: text(fields.repo_url),
		repo_id: fields.repo_id,
		visibility: fields.visibility,
		owner_id: owner_id ?? undefined,
		deleted: false,
		specification: project?.specification ?? null,
		current_version: project?.current_version ?? null,
	});

	async function save(): Promise<void> {
		setError(null);
		if (fields.project_id.trim() === "") {
			setError("a project needs an id");
			setIdError("required");
			return;
		}
		const scan_error = scanning?.error();
		if (scan_error) {
			setError(scan_error);
			return;
		}

		setSaving(true);
		if (mode === "create" || project_dirty()) {
			const result = await client.projects.upsert(upsert_body());
			if (!result.ok) {
				log.error("Error saving project", undefined, { error: result.error });
				setError(`couldn't save the project: ${result.error.message}`);
				setSaving(false);
				return;
			}
		}
		if (project && scanning?.dirty()) {
			const result = await client.projects.config.save({ ...scanning.request(), id: project.id });
			if (!result.ok) {
				log.error("Error saving config", undefined, { error: result.error });
				setError(`couldn't save the scanning settings: ${result.error.message}`);
				setSaving(false);
				return;
			}
		}

		const slug = fields.project_id.trim();
		if (mode === "create") {
			window.location.href = `/project/${slug}`;
			return;
		}
		if (slug !== project?.project_id) {
			window.location.href = `/project/${slug}/settings`;
			return;
		}
		window.location.reload();
	}

	async function scan(): Promise<void> {
		if (!project) return;
		setScanBusy(true);
		setScanFailed(false);
		setScanMessage(null);
		const stream = await client.projects.scan.initiate(project.id);
		const reader = stream.getReader();
		for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
			setScanMessage("scanning…");
		}
		setScanMessage("scan finished; review the changes on the updates page");
		setScanBusy(false);
	}

	const run_scan = () => {
		run_task(
			scan().catch((e: unknown) => {
				log.error("Error scanning repository", e);
				setScanFailed(true);
				setScanMessage(`couldn't scan the repository: ${e instanceof Error ? e.message : "unknown error"}`);
				setScanBusy(false);
			}),
			{ component: "project-settings", action: "scan" },
		);
	};

	const scan_action =
		mode === "edit" && project?.repo_url
			? {
					run: run_scan,
					get busy() {
						return scan_busy();
					},
					get message() {
						return scan_message();
					},
					get failed() {
						return scan_failed();
					},
				}
			: undefined;

	const import_repo = (name: string) => {
		setImporter(name);
		const repo = repos.find((r) => r.name === name) ?? null;
		setImported(repo);
		if (!repo) return;
		setIdError(undefined);
		setFields({
			project_id: repo.name,
			name: repo.name,
			description: repo.description ?? "",
			visibility: repo.private ? "PRIVATE" : "PUBLIC",
			repo_url: repo.html_url ?? "",
			repo_id: repo.id,
		});
	};

	const clear_import = () => {
		setImporter("");
		setImported(null);
		setFields({ project_id: "", name: "", description: "", repo_url: "", repo_id: null });
	};

	/** The github repo picker replaces the free-text URL input in edit mode, when the app has installations. */
	const repo_picker_data = (): GithubSettingsData | null =>
		mode === "edit" && github !== null && github.installations.length > 0 ? github : null;

	const save_label = mode === "create" ? "create project" : "save";

	return (
		<div class="stack stack-lg" id="project-settings" data-testid="project-settings">
			<Show when={mode === "create" && import_state === "unlinked"}>
				<Banner
					tone="info"
					title="connect GitHub to import a repo"
					data-testid="github-connect"
					actions={
						<a href="/api/auth/login" class="btn btn-secondary btn-sm">
							connect GitHub
						</a>
					}
				>
					devpad has no GitHub access for this session. You can still create a project by hand below.
				</Banner>
			</Show>
			<Show when={mode === "create" && import_state === "unavailable"}>
				<Banner tone="warning" title="your GitHub repos couldn't be loaded" data-testid="github-unavailable">
					Importing is unavailable right now. You can still create a project by hand below.
				</Banner>
			</Show>
			<Show when={mode === "create" && import_state === "ok"}>
				<Fieldset legend="import from GitHub">
					<FormField label="repository" id="project-importer" description="Pick a repo to fill in the fields below.">
						<div class="row row-sm">
							<Input
								id="project-importer"
								list="repo-list"
								placeholder="search your repos"
								value={importer()}
								onChange={(e) => {
									import_repo(e.currentTarget.value);
								}}
							/>
							<Button variant="ghost" size="sm" id="importer-clear" onClick={clear_import}>
								clear
							</Button>
						</div>
						<datalist id="repo-list">
							<For each={repos}>{(repo) => <option value={repo.name}>{repo.name}</option>}</For>
						</datalist>
					</FormField>
				</Fieldset>
			</Show>

			<Fieldset legend="project">
				<div class="form-grid">
					<FormField label="project id" id="project_id" required error={id_error()}>
						<Input
							id="project_id"
							required
							error={id_error() !== undefined}
							aria-invalid={id_error() !== undefined}
							value={fields.project_id}
							onInput={(e) => {
								setFields("project_id", e.currentTarget.value);
								setIdError(undefined);
							}}
						/>
					</FormField>
					<FormField label="name" id="name">
						<Input
							id="name"
							value={fields.name}
							onInput={(e) => {
								setFields("name", e.currentTarget.value);
							}}
						/>
					</FormField>
					<FormField label="status" id="status">
						<Select
							id="status"
							value={fields.status}
							onChange={(e) => {
								setFields("status", e.currentTarget.value as ProjectStatus);
							}}
						>
							<For each={STATUS_OPTIONS}>{(option) => <option value={option.value}>{option.label}</option>}</For>
						</Select>
					</FormField>
					<FormField label="visibility" id="visibility">
						<Select
							id="visibility"
							value={fields.visibility}
							onChange={(e) => {
								setFields("visibility", e.currentTarget.value as ProjectVisibility);
							}}
						>
							<For each={VISIBILITY_OPTIONS}>{(option) => <option value={option.value}>{option.label}</option>}</For>
						</Select>
					</FormField>
					<FormField label="description" id="description" class="form-grid-wide">
						<Input
							id="description"
							value={fields.description}
							onInput={(e) => {
								setFields("description", e.currentTarget.value);
							}}
						/>
					</FormField>
					<FormField label={repo_picker_data() ? "github repo" : "github url"} id="github_url" class="form-grid-wide">
						<Show
							when={repo_picker_data()}
							keyed
							fallback={
								<>
									<Input
										id="github_url"
										type="url"
										disabled={imported() !== null}
										placeholder="https://github.com/owner/repo"
										value={fields.repo_url}
										onInput={(e) => {
											setFields("repo_url", e.currentTarget.value);
										}}
									/>
									<Show when={mode === "edit"}>
										<p class="text-xs text-faint github-fallback-note">
											no github app installations yet —{" "}
											<a class="github-inline-link" href="/account">
												connect github on your account
											</a>{" "}
											to pick a repo here.
										</p>
									</Show>
								</>
							}
						>
							{(data) => (
								<GithubRepoPicker
									id="github_url"
									data={data}
									project_id={project?.id ?? null}
									current_repo_url={project?.repo_url ?? null}
									value={fields.repo_url}
									on_pick={(repo) => {
										setFields({ repo_url: `https://github.com/${repo.repo}`, repo_id: repo.repo_id });
									}}
								/>
							)}
						</Show>
					</FormField>
					<FormField label="icon url" id="icon_url">
						<Input
							id="icon_url"
							type="url"
							value={fields.icon_url}
							onInput={(e) => {
								setFields("icon_url", e.currentTarget.value);
							}}
						/>
					</FormField>
					<FormField label="link text" id="link_text">
						<Input
							id="link_text"
							value={fields.link_text}
							onInput={(e) => {
								setFields("link_text", e.currentTarget.value);
							}}
						/>
					</FormField>
					<FormField label="link url" id="link_url">
						<Input
							id="link_url"
							type="url"
							value={fields.link_url}
							onInput={(e) => {
								setFields("link_url", e.currentTarget.value);
							}}
						/>
					</FormField>
				</div>
			</Fieldset>

			{scanning && scanning_props && (
				<ScanningFieldset
					scanning={scanning}
					branches={scanning_props.branches}
					user_tags={scanning_props.user_tags}
					scan={scan_action}
				/>
			)}

			<Show when={error()}>
				<Banner tone="error" title="not saved" data-testid="project-settings-error">
					{error()}
				</Banner>
			</Show>

			<div class="row row-end form-actions">
				<Show when={mode === "edit" && dirty()}>
					<span class="text-xs text-faint">unsaved changes</span>
					<Button
						variant="ghost"
						onClick={() => {
							window.location.reload();
						}}
					>
						discard
					</Button>
				</Show>
				<Button
					variant="primary"
					id="submit"
					loading={saving()}
					disabled={mode === "edit" && !dirty()}
					onClick={() => {
						run_task(save(), { component: "project-settings", action: "save" });
					}}
				>
					{save_label}
				</Button>
			</div>
		</div>
	);
}
