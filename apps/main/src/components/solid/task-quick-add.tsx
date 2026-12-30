import { getBrowserClient } from "@devpad/core/ui/client";
import { Select } from "@f0rbit/ui";
import type { TaskWithDetails } from "@devpad/schema";
import Loader from "lucide-solid/icons/loader";
import Plus from "lucide-solid/icons/plus";
import { createSignal, For, Show } from "solid-js";
import { track } from "@/lib/pulse";
import { run_task } from "@/lib/run-task";
import { warn_before_unload } from "@/lib/unload-warning";
import { PRIORITY_OPTIONS } from "@/utils/task-status";

type Props = {
	project_id: string;
	user_id: string;
	onCreated: (task: TaskWithDetails) => void;
	input_ref?: (input: HTMLInputElement) => void;
};

export function TaskQuickAdd({ project_id, user_id, onCreated, input_ref }: Props) {
	const [title, setTitle] = createSignal("");
	warn_before_unload(() => title().trim().length > 0);
	const [priority, setPriority] = createSignal<"LOW" | "MEDIUM" | "HIGH">("LOW");
	const [loading, setLoading] = createSignal(false);
	const [error, setError] = createSignal("");

	const handleSubmit = async () => {
		const trimmed = title().trim();
		if (!trimmed || loading()) return;

		setLoading(true);
		setError("");

		const client = getBrowserClient();
		const result = await client.tasks.upsert({
			owner_id: user_id,
			title: trimmed,
			project_id,
			priority: priority(),
		});

		setLoading(false);

		if (!result.ok) {
			setError(result.error.message);
			return;
		}

		setTitle("");
		setPriority("LOW");
		onCreated(result.value);
		track("task_created", { project_id, task_id: result.value.task.id });
	};

	const handleKeyDown = (e: KeyboardEvent) => {
		if (e.key === "Enter") {
			e.preventDefault();
			run_task(handleSubmit(), { component: "task-quick-add", action: "submit" });
		}
	};

	return (
		<div class="row task-quick-add">
			<input
				ref={(el) => {
					input_ref?.(el);
				}}
				type="text"
				aria-label="new task title"
				class="input task-quick-add-title"
				placeholder="add task…"
				value={title()}
				onInput={(e) => setTitle(e.target.value)}
				onKeyDown={handleKeyDown}
				disabled={loading()}
			/>
			<Select
				class="task-quick-add-priority"
				aria-label="priority"
				value={priority()}
				onChange={(e) => setPriority(e.target.value as "LOW" | "MEDIUM" | "HIGH")}
				disabled={loading()}
			>
				<For each={PRIORITY_OPTIONS}>{(option) => <option value={option.value}>{option.label}</option>}</For>
			</Select>
			<button
				type="button"
				class="btn btn-ghost btn-icon btn-sm"
				onClick={() => {
					run_task(handleSubmit(), { component: "task-quick-add", action: "submit" });
				}}
				disabled={loading()}
			>
				<Show when={loading()} fallback={<Plus class="task-quick-add-icon" />}>
					<Loader class="animate-spin task-quick-add-icon" />
				</Show>
			</button>
			<Show when={error()}>
				<span class="text-error text-xs">{error()}</span>
			</Show>
		</div>
	);
}
