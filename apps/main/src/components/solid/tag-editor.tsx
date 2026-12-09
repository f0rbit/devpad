import IslandBoundary from "@/components/solid/pipelines/island-boundary";
import { getBrowserClient } from "@devpad/core/ui/client";
import { TAG_COLOURS, type TagWithTypedColor as Tag, type TagColor, type UpsertTag } from "@devpad/schema";
import {
	Banner,
	Button,
	Checkbox,
	DataTable,
	Dropdown,
	DropdownItem,
	DropdownMenu,
	DropdownTrigger,
	Empty,
	Input,
	type DataTableColumn,
} from "@f0rbit/ui";
import Plus from "lucide-solid/icons/plus";
import Trash from "lucide-solid/icons/trash";
import X from "lucide-solid/icons/x";
import { type Accessor, createSignal, For, type JSX, Show } from "solid-js";
import { createStore } from "solid-js/store";
import { log } from "@/lib/pulse";
import { run_task } from "@/lib/run-task";

/* Tag manager: one DataTable row per tag, edited in place, saved together. */

type TagRow = UpsertTag & { id: string };

const TAG_COLOUR_NAMES = Object.keys(TAG_COLOURS) as TagColor[];

export function TagEditor({ tags, owner_id }: { tags: Tag[]; owner_id: string }) {
	const [rows, setRows] = createStore<TagRow[]>(tags.map((t) => ({ ...t, id: t.id })));
	const [saving, setSaving] = createSignal(false);
	const [error, setError] = createSignal<string | null>(null);

	const live = () => rows.filter((row) => !row.deleted);
	const index_of = (id: string) => rows.findIndex((row) => row.id === id);

	const add = () => {
		setRows(rows.length, { id: crypto.randomUUID(), title: "", color: null, deleted: false, owner_id, render: true });
	};

	const remove = (id: string) => {
		setRows(index_of(id), "deleted", true);
	};

	async function save() {
		setSaving(true);
		setError(null);
		const values = rows.filter((row) => row.title.trim() !== "").map((row) => ({ ...row, owner_id }));
		const result = await getBrowserClient().tasks.saveTags(values);
		if (!result.ok) {
			log.error("Error saving tags", undefined, { error: result.error });
			setError(`couldn't save tags: ${result.error.message}`);
			setSaving(false);
			return;
		}
		window.location.reload();
	}

	const columns: DataTableColumn<TagRow>[] = [
		{
			key: "title",
			header: "tag",
			render: (row) => (
				<Input
					aria-label="tag name"
					placeholder="tag name"
					value={row.title}
					onInput={(e) => {
						setRows(index_of(row.id), "title", e.currentTarget.value);
					}}
				/>
			),
		},
		{
			key: "color",
			header: "colour",
			width: "180px",
			render: (row) => (
				<TagColourPicker
					value={() => row.color ?? null}
					onChange={(colour) => {
						setRows(index_of(row.id), "color", colour);
					}}
				/>
			),
		},
		{
			key: "render",
			header: "show on tasks",
			width: "120px",
			align: "center",
			render: (row) => (
				<Checkbox
					aria-label={`show ${row.title || "this tag"} on tasks`}
					checked={row.render}
					onChange={(e) => {
						setRows(index_of(row.id), "render", e.currentTarget.checked);
					}}
				/>
			),
		},
		{
			key: "remove",
			header: "",
			width: "48px",
			align: "right",
			render: (row) => (
				<Button
					variant="ghost"
					tone="error"
					size="sm"
					icon
					label={`delete ${row.title || "tag"}`}
					onClick={() => {
						remove(row.id);
					}}
				>
					<Trash size={16} />
				</Button>
			),
		},
	];

	return (
		<div class="stack" data-testid="tag-editor">
			<Show when={error()}>
				<Banner tone="error" size="compact">
					{error()}
				</Banner>
			</Show>

			<DataTable
				label="tags"
				rows={live()}
				rowKey={(row) => row.id}
				columns={columns}
				empty={<Empty title="no tags yet" description="Tags group tasks across projects. Add one to get started." />}
			/>

			<div class="row row-between">
				<Button variant="secondary" onClick={add}>
					<Plus size={16} /> add tag
				</Button>
				<Button
					variant="primary"
					loading={saving()}
					onClick={() => {
						run_task(save(), { component: "tag-editor", action: "save" });
					}}
				>
					save
				</Button>
			</div>
		</div>
	);
}

/** Colour dropdown: swatches come from the TAG_COLOURS data, never literals in the source. */
function TagColourPicker({
	value,
	onChange,
}: {
	value: Accessor<TagColor | null>;
	onChange: (value: TagColor | null) => void;
}) {
	return (
		<Dropdown>
			<DropdownTrigger>
				<Button variant="secondary" size="sm" class="tag-colour-trigger">
					<Show when={value()} fallback={<span class="text-faint">no colour</span>}>
						{(colour) => <TagBadge name={() => colour()} colour={() => colour()} />}
					</Show>
				</Button>
			</DropdownTrigger>
			<DropdownMenu>
				<For each={TAG_COLOUR_NAMES}>
					{(name) => (
						<DropdownItem
							active={value() === name}
							onClick={() => {
								onChange(name);
							}}
						>
							<TagBadge name={() => name} colour={() => name} />
						</DropdownItem>
					)}
				</For>
				<DropdownItem
					active={value() === null}
					onClick={() => {
						onChange(null);
					}}
				>
					<TagBadge name={() => "none"} colour={() => null} />
				</DropdownItem>
			</DropdownMenu>
		</Dropdown>
	);
}

/** The tag's colours are data (TAG_COLOURS), handed to CSS as custom properties. */
const tag_style = (colour: TagColor | null): JSX.CSSProperties | undefined => {
	if (!colour) return undefined;
	const spec = TAG_COLOURS[colour];
	return { "--tag-bg": spec.colour, "--tag-fg": spec.text, "--tag-border": spec.border };
};

export function TagBadge({
	name,
	colour,
	onRemove,
}: {
	name: Accessor<string>;
	colour: Accessor<TagColor | null>;
	onRemove?: () => void;
}) {
	return (
		<span style={tag_style(colour())} class="tag-badge">
			{name()}
			{onRemove && (
				<button type="button" class="tag-badge-remove" aria-label={`remove ${name()}`} onClick={onRemove}>
					<X size={14} />
				</button>
			)}
		</span>
	);
}

// Default export for Astro compatibility
export default function TagEditorIsland(props: Parameters<typeof TagEditor>[0]) {
	return (
		<IslandBoundary component="TagEditor">
			<TagEditor {...props} />
		</IslandBoundary>
	);
}
