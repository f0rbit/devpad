import type { Category as SchemaCategory } from "@devpad/schema/blog";
import { Banner, Button, Fieldset, FormField, Input, Select } from "@f0rbit/ui";
import { type Component, createEffect, createSignal, For, Show } from "solid-js";
import { run_task } from "@/lib/run-task";
import { form } from "../../lib/form-utils";

type Category = Pick<SchemaCategory, "id" | "name" | "parent">;

type CategoryFormProps = {
	categories: Category[];
	onSubmit: (data: { name: string; parent: string }) => Promise<void>;
	defaultParent: string;
	highlighted: boolean;
};

const CategoryForm: Component<CategoryFormProps> = (props) => {
	const [name, setName] = createSignal("");
	const [parent, setParent] = createSignal(props.defaultParent);
	const formState = form.create();
	const parents = () => ["root", ...props.categories.map((c) => c.name).filter((n) => n !== "root")];
	let sectionRef: HTMLFieldSetElement | undefined;
	let nameInputRef: HTMLInputElement | undefined;

	createEffect(() => {
		setParent(props.defaultParent);
		if (!props.highlighted) return;
		sectionRef?.scrollIntoView({ behavior: "smooth", block: "center" });
		nameInputRef?.focus();
	});

	const handleSubmit = async (e: Event) => {
		e.preventDefault();
		const trimmedName = name().trim();
		if (!trimmedName) return;

		await formState.handleSubmit(async () => {
			await props.onSubmit({ name: trimmedName, parent: parent() });
			setName("");
			setParent("root");
		});
	};

	return (
		<Fieldset
			ref={(el) => {
				sectionRef = el;
			}}
			legend="new category"
			highlighted={props.highlighted}
		>
			<form
				class="stack"
				onSubmit={(e) => {
					run_task(handleSubmit(e), { component: "category-form", action: "submit" });
				}}
			>
				<Show when={formState.error()}>
					<Banner tone="error" title="couldn't create the category">
						{formState.error()}
					</Banner>
				</Show>
				<div class="form-grid">
					<FormField label="name" id="category-name">
						<Input
							id="category-name"
							ref={(el) => {
								nameInputRef = el;
							}}
							value={name()}
							onInput={(e) => setName(e.currentTarget.value)}
							placeholder="category name"
							disabled={formState.submitting()}
						/>
					</FormField>
					<FormField label="parent" id="category-parent">
						<Select
							id="category-parent"
							disabled={formState.submitting()}
							onChange={(e) => setParent(e.currentTarget.value)}
						>
							<For each={parents()}>
								{(option) => (
									<option value={option} selected={parent() === option}>
										{option}
									</option>
								)}
							</For>
						</Select>
					</FormField>
				</div>
				<div class="row form-actions">
					<Button
						type="submit"
						variant="primary"
						loading={formState.submitting()}
						disabled={formState.submitting() || !name().trim()}
					>
						create category
					</Button>
				</div>
			</form>
		</Fieldset>
	);
};

export default CategoryForm;
