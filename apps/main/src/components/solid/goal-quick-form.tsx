import { bind_value } from "@devpad/core/ui";
import { getBrowserClient } from "@devpad/core/ui/client";
import type { Goal, Milestone } from "@devpad/schema";
import { Banner, Button, Card, FormField, Input, Select, Textarea } from "@f0rbit/ui";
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
			setErrorMessage("a goal needs a name");
			return;
		}

		if (!state.milestone_id) {
			setErrorMessage("pick a milestone for the goal");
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
					setErrorMessage("this goal no longer exists");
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
			setErrorMessage(`couldn't ${mode === "create" ? "create" : "save"} the goal; try again`);
			setRequestState("error");

			setTimeout(() => {
				setRequestState("idle");
			}, 3000);
		}
	};

	const busy = () => requestState() === "loading";

	return (
		<Card class="goal-quick-form">
			<form
				onSubmit={(e) => {
					run_task(handleSubmit(e), { component: "goal-quick-form", action: "submit" });
				}}
				class="stack stack-sm"
			>
				<h4 class="goal-quick-form-title">{mode === "create" ? "new goal" : "edit goal"}</h4>

				<FormField label="name" id="goal-name" required>
					<Input
						id="goal-name"
						value={state.name}
						onInput={(e) => {
							setState({ name: e.currentTarget.value });
						}}
						placeholder="what does done look like?"
						disabled={busy()}
						required
					/>
				</FormField>

				<FormField
					label="milestone"
					id="goal-milestone"
					required
					description={mode === "edit" ? "a goal's milestone can't change once it exists" : undefined}
				>
					<Select
						id="goal-milestone"
						value={state.milestone_id}
						onChange={(e) => {
							setState({ milestone_id: e.currentTarget.value });
						}}
						disabled={busy() || mode === "edit"}
						required
					>
						<option value="">pick a milestone</option>
						<For each={milestones}>
							{(milestone) => (
								<option value={milestone.id} selected={milestone.id === state.milestone_id}>
									{milestone.name}
								</option>
							)}
						</For>
					</Select>
				</FormField>

				<FormField label="description" id="goal-description">
					<Textarea
						id="goal-description"
						ref={bind_value(() => state.description)}
						onInput={(e) => {
							setState({ description: e.currentTarget.value });
						}}
						placeholder="optional"
						disabled={busy()}
						rows={3}
					/>
				</FormField>

				<FormField label="target date" id="goal-target-time">
					<Input
						type="date"
						id="goal-target-time"
						value={state.target_time ? state.target_time.split("T")[0] : ""}
						onInput={(e) => {
							setState({ target_time: e.currentTarget.value ? e.currentTarget.value + "T00:00:00.000Z" : "" });
						}}
						disabled={busy()}
					/>
				</FormField>

				<Show when={errorMessage()}>
					<Banner tone="error" size="compact">
						{errorMessage()}
					</Banner>
				</Show>

				<div class="row row-end">
					<Button variant="ghost" type="button" onClick={onCancel} disabled={busy()}>
						cancel
					</Button>
					<Button variant="primary" type="submit" loading={busy()}>
						{requestState() === "success" ? "saved" : mode === "create" ? "create goal" : "save goal"}
					</Button>
				</div>
			</form>
		</Card>
	);
}
