import type { Project } from "@devpad/schema";
import { Select } from "@f0rbit/ui";
import { For, onMount } from "solid-js";

export function ProjectSelector({
	project_map,
	default_id,
	callback,
	disabled,
	id = "project-selector",
	placeholder = "no project",
}: {
	project_map: Record<string, Project>;
	default_id: string | null;
	callback: (project_id: string | null) => void;
	disabled: boolean;
	id?: string;
	placeholder?: string;
}) {
	let ref!: HTMLSelectElement;

	onMount(() => {
		if (default_id) {
			ref.value = default_id;
		}
	});

	return (
		<Select
			ref={ref}
			id={id}
			value={default_id ?? ""}
			disabled={disabled}
			onChange={(e) => {
				const project_id = e.currentTarget.value;
				callback(project_id === "" ? null : project_id);
			}}
		>
			<option value="">{placeholder}</option>
			<For each={Object.keys(project_map)}>
				{(project_id) => <option value={project_id}>{project_map[project_id].name}</option>}
			</For>
		</Select>
	);
}
