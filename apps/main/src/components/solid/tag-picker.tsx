/* solid-js component to pick a selection of tags. it should store the list in the data-attribute of the container, so we can access it from other js scripts. input should be a input element with a datalist of tags with the name and value of the id. the user can input a tag that isn't within the list, and this would have the id of null but pass through the name and a random colour that is generated for it. upon saving the item, these new tags are then inserted into the db & saved. the "new" tags should have some sort of bright green outline on the badge. */

import type { TagWithTypedColor as Tag, UpsertTag } from "@devpad/schema";
import { Button, Input, Select } from "@f0rbit/ui";
import Plus from "lucide-solid/icons/plus";
import { createEffect, createSignal, For } from "solid-js";
import { TagBadge } from "@/components/solid/tag-editor";

export function TagSelect(props: {
	tags: Tag[];
	onSelect: (tag: Tag | null) => void;
	id?: string;
	/** Bind to reset the control from outside; omit to leave it uncontrolled. */
	value?: string;
}) {
	function select(tag_id: string) {
		const found = props.tags.find((t) => t.id === tag_id) ?? null;
		props.onSelect(found);
	}

	return (
		<Select
			id={props.id}
			class="tag-select"
			aria-label="filter by tag"
			value={props.value}
			onChange={(e) => {
				select(e.currentTarget.value);
			}}
		>
			<option value="">any tag</option>
			{props.tags.map((tag) => (
				<option value={tag.id}>{tag.title}</option>
			))}
		</Select>
	);
}

type Props = {
	currentTags: UpsertTag[];
	availableTags: Tag[];
	owner_id: string;
	onChange: (tags: UpsertTag[]) => void;
};

export function TagPicker({ currentTags, availableTags, owner_id, onChange }: Props) {
	const [tags, setTags] = createSignal(currentTags);
	let input!: HTMLInputElement;
	let container!: HTMLDivElement;
	let isInitialMount = true;

	createEffect(() => {
		const currentTagsValue = tags();
		// Skip the initial mount to avoid calling onChange unnecessarily
		if (!isInitialMount) {
			onChange(currentTagsValue);
		}
		isInitialMount = false;
	});

	function add() {
		const value = input.value.trim();
		if (value.length === 0 || value === "") return;
		// check to see if we have selected an option from the input datalist
		const selected = value ? input.list?.querySelector(`option[value="${value}"]`) : null;
		if (selected) {
			const sel_id = selected.getAttribute("data-id");
			if (sel_id) {
				// if we have, add it to the list
				const found = availableTags.find((t) => t.id === sel_id);
				if (found) {
					addTag(found);
					return;
				}
			}
		}
		// if we haven't check to see if we have one with the same name
		const existing = availableTags.find((t) => t.title === value);
		if (existing) {
			// if we do, add it to the list
			addTag(existing);
		} else {
			// if we don't, add a new tag
			addTag({ title: input.value, id: undefined, color: null, deleted: false, owner_id, render: true });
		}
	}

	function addTag(id: UpsertTag) {
		setTags([...tags(), id]);
		input.value = "";
		input.focus();
	}

	function removeTag(tag: UpsertTag) {
		if (tag.id == null) {
			// filter by name
			const newTags = tags().filter((t) => t.title !== tag.title);
			setTags(newTags);
		} else {
			const newTags = tags().filter((t) => t.id !== tag.id);
			setTags(newTags);
		}
	}

	return (
		<div ref={container} class="tag-picker">
			<div class="row row-sm">
				<Input
					id="tags"
					list="tag-options"
					ref={input}
					placeholder="add a tag…"
					onKeyPress={(e) => {
						if (e.key === "Enter") add();
					}}
				/>
				<Button variant="secondary" icon label="add tag" onClick={add}>
					<Plus size={16} />
				</Button>
			</div>
			<datalist id="tag-options">
				{availableTags.map((tag) => (
					<option data-id={tag.id} value={tag.title}>
						{tag.title}
					</option>
				))}
			</datalist>
			<div class="cluster">
				<For each={tags()}>
					{(tag) => (
						<TagBadge
							name={() => tag.title}
							colour={() => tag.color ?? null}
							onRemove={() => {
								removeTag(tag);
							}}
						/>
					)}
				</For>
			</div>
		</div>
	);
}
