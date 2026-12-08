import { getBrowserClient } from "@devpad/core/ui/client";
import type { Goal, Milestone } from "@devpad/schema";
import Check from "lucide-solid/icons/check";
import Loader from "lucide-solid/icons/loader";
import X from "lucide-solid/icons/x";
import { createSignal, For, Show } from "solid-js";
import { createStore } from "solid-js/store";
import { log } from "@/lib/pulse";
import { run_task } from "@/lib/run-task";

type Props = {
	mode: "create" | "edit";
	goal: Goal | null;
	milestones: Milestone[];
	onSuccess: (goal: Goal) => void;
	onCancel: () => void;
};

export function GoalQuickForm({ mode, goal, milestones, onSuccess, onCancel }: Props) {
	const [state, setState] = createStore({
		name: goal?.name ?? "",
		description: goal?.description ?? "",
		milestone_id: goal?.milestone_id ?? milestones[0]?.id,
		target_time: goal?.target_time ?? "",
	});

	const [requestState, setRequestState] = createSignal<"idle" | "loading" | "success" | "error">("idle");
	const [errorMessage, setErrorMessage] = createSignal("");

	const handleSubmit = async (e: Event) => {
		e.preventDefault();

		if (!state.name.trim()) {
			setErrorMessage("Goal name is required");
			return;
		}

		if (!state.milestone_id) {
			setErrorMessage("Please select a milestone");
			return;
		}

		setRequestState("loading");
		setErrorMessage("");

		try {
			const apiClient = getBrowserClient();

			let result;
			if (mode === "create") {
				const createResult = await apiClient.goals.create({
					milestone_id: state.milestone_id,
					name: state.name.trim(),
					description: state.description.trim() || undefined,
					target_time: state.target_time || undefined,
				});
				if (!createResult.ok) throw new Error(createResult.error.message);
				result = createResult.value;
			} else {
				if (!goal) {
					setErrorMessage("Cannot edit: goal not found");
					setRequestState("error");
					return;
				}
				const updateResult = await apiClient.goals.update(goal.id, {
					name: state.name.trim(),
					description: state.description.trim() || undefined,
					target_time: state.target_time || undefined,
				});
				if (!updateResult.ok) throw new Error(updateResult.error.message);
				result = updateResult.value;
			}

			setRequestState("success");
			setTimeout(() => {
				onSuccess(result);
			}, 500);
		} catch (error) {
			log.error(`Error ${mode}ing goal`, error);
			setErrorMessage(`Failed to ${mode} goal. Please try again.`);
			setRequestState("error");

			setTimeout(() => {
				setRequestState("idle");
			}, 3000);
		}
	};

	return (
		<div class="card card-flat" style={{ "margin-top": "8px" }}>
			<h4>{mode === "create" ? "Create New Goal" : "Edit Goal"}</h4>

			<form
				onSubmit={(e) => {
					run_task(handleSubmit(e), { component: "goal-quick-form", action: "submit" });
				}}
				class="stack stack-sm"
			>
				<div class="form-field">
					<label for="goal-name" class="form-field-label">
						Goal Name *
					</label>
					<input
						type="text"
						id="goal-name"
						value={state.name}
						onInput={(e) => {
							setState({ name: e.target.value });
						}}
						placeholder="Enter goal name..."
						disabled={requestState() === "loading"}
						required
					/>
				</div>

				<div class="form-field">
					<label for="goal-milestone" class="form-field-label">
						Milestone *
					</label>
					<select
						id="goal-milestone"
						value={state.milestone_id}
						onChange={(e) => {
							setState({ milestone_id: e.target.value });
						}}
						disabled={requestState() === "loading" || mode === "edit"}
						required
					>
						<option value="">Select milestone</option>
						<For each={milestones}>
							{(milestone) => (
								<option value={milestone.id} selected={milestone.id === state.milestone_id}>
									{milestone.name}
								</option>
							)}
						</For>
					</select>
					<Show when={mode === "edit"}>
						<small class="text-xs text-subtle">Milestone cannot be changed when editing</small>
					</Show>
				</div>

				<div class="form-field">
					<label for="goal-description" class="form-field-label">
						Description
					</label>
					<textarea
						id="goal-description"
						value={state.description}
						onInput={(e) => {
							setState({ description: e.target.value });
						}}
						placeholder="Optional description..."
						disabled={requestState() === "loading"}
						rows={3}
					/>
				</div>

				<div class="form-field">
					<label for="goal-target-time" class="form-field-label">
						Target Date
					</label>
					<input
						type="date"
						id="goal-target-time"
						value={state.target_time ? state.target_time.split("T")[0] : ""}
						onInput={(e) => {
							setState({ target_time: e.target.value ? e.target.value + "T00:00:00.000Z" : "" });
						}}
						disabled={requestState() === "loading"}
					/>
				</div>

				<Show when={errorMessage()}>
					<div class="form-field-error">{errorMessage()}</div>
				</Show>

				<div class="row row-end" style={{ "margin-top": "4px" }}>
					<button type="button" onClick={onCancel} disabled={requestState() === "loading"} class="btn btn-secondary">
						Cancel
					</button>
					<button type="submit" disabled={requestState() === "loading"} class="btn btn-primary">
						<Show when={requestState() === "loading"}>
							<Loader class="icon animate-spin" size={16} />
						</Show>
						<Show when={requestState() === "success"}>
							<Check class="icon" style={{ color: "var(--success-fg)" }} size={16} />
						</Show>
						<Show when={requestState() === "error"}>
							<X class="icon" style={{ color: "var(--error-fg)" }} size={16} />
						</Show>
						{mode === "create" ? "Create Goal" : "Update Goal"}
					</button>
				</div>
			</form>
		</div>
	);
}
