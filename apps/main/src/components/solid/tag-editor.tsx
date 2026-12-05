import IslandBoundary from "@/components/solid/pipelines/island-boundary";
import { getBrowserClient } from "@devpad/core/ui/client";
import { TAG_COLOURS, type TagWithTypedColor as Tag, type TagColor, type UpsertTag } from "@devpad/schema";
import ChevronDown from "lucide-solid/icons/chevron-down";
import ChevronUp from "lucide-solid/icons/chevron-up";
import Eye from "lucide-solid/icons/eye";
import Plus from "lucide-solid/icons/plus";
import Save from "lucide-solid/icons/save";
import Trash from "lucide-solid/icons/trash";
import X from "lucide-solid/icons/x";
import { type Accessor, createSignal, For } from "solid-js";
import { log } from "@/lib/pulse";
import { run_task } from "@/lib/run-task";

/* solid-js component that takes a list of tags and gives create, update, and delete options to the user. */

type TagProp = UpsertTag;

export function TagEditor({ tags, owner_id }: { tags: Tag[]; owner_id: string }) {
	const [currentTags, setCurrentTags] = createSignal(tags as TagProp[]);
	const [creating, setCreating] = createSignal(false);

	function upsert(tag: TagProp) {
		if (tag.id && tag.id !== "") {
			const new_tags = currentTags().map((t) => (t.id === tag.id ? tag : t));
			setCurrentTags(new_tags);
		} else {
			tag.id = crypto.randomUUID();
			setCurrentTags([...currentTags(), tag]);
			setCreating(false);
		}
	}

	function remove(id: string | undefined) {
		if (!id) return;
		const new_tags = currentTags().map((t) => (t.id === id ? { ...t, deleted: true } : t));
		setCurrentTags(new_tags);
	}

	function create() {
		setCreating(true);
	}

	async function save() {
		if (creating()) return;
		try {
			const values = currentTags().map((t) => ({ ...t, owner_id }));
			const apiClient = getBrowserClient();
			const result = await apiClient.tasks.saveTags(values);
			if (!result.ok) {
				log.error("Error saving tags", undefined, { error: result.error });
				return;
			}
			window.location.reload();
		} catch (error) {
			log.error("Error saving tags", error);
		}
	}

	return (
		<div class="stack stack-sm" style="gap: 5px;">
			{currentTags().length === 0 && !creating() ? <p>you haven't created any tags yet</p> : null}

			<div class="tag-grid">
				<div>Title</div>
				<div>Color</div>
				<div style="margin: auto auto;" title="Render tag in tasks list">
					<Eye size={16} />
				</div>
				<div></div>
				<For each={currentTags()}>
					{(tag) => !tag.deleted && <TagLine tag={tag} upsert={upsert} remove={remove} owner_id={owner_id} />}
				</For>
				{creating() && <TagLine tag={null} upsert={upsert} remove={remove} owner_id={owner_id} />}
			</div>

			<a role="button" onClick={create} class="row row-sm" style="margin-top: 10px">
				<Plus size={16} />
				add
			</a>
			<a
				role="button"
				onClick={() => {
					run_task(save(), { component: "tag-editor", action: "save" });
				}}
				class="row row-sm"
				style="margin-top: 10px"
			>
				<Save size={16} />
				save
			</a>
		</div>
	);
}

function TagLine({
	tag,
	upsert,
	remove,
	owner_id,
}: {
	tag: TagProp | null;
	upsert: (tag: TagProp) => void;
	remove: (id: string | undefined) => void;
	owner_id: string;
}) {
	const is_new = !tag || tag.id == null || tag.id === "";
	const [title, setTitle] = createSignal(tag?.title ?? "");
	const [color, setColor] = createSignal<TagColor | null>(tag?.color ?? null);
	const [render, setRender] = createSignal(tag?.render ?? true);

	function save() {
		if (is_new) {
			upsert({ title: title(), color: color(), deleted: false, owner_id: owner_id, render: render() });
		} else {
			upsert({ ...tag, title: title(), color: color(), render: render() });
		}
	}

	return (
		<>
			<input
				type="text"
				value={title()}
				onInput={(e) => setTitle(e.currentTarget.value)}
				onChange={save}
				style={{
					background: "var(--bg-alt)",
					border: "1px solid var(--border)",
					padding: "5px",
					"border-radius": "5px",
					"font-size": "14px",
					width: "100%",
				}}
			/>
			<TagColourPicker
				value={color}
				onChange={(col) => {
					setColor(col);
					save();
				}}
				enabled={() => true}
			/>
			<div
				style={{
					background: "var(--bg-alt)",
					border: "1px solid var(--border)",
					padding: "5px",
					"border-radius": "5px",
					"font-size": "small",
				}}
			>
				<input type="checkbox" checked={render()} onInput={(e) => setRender(e.currentTarget.checked)} onChange={save} />
			</div>
			{tag?.id && (
				<a
					role="button"
					onClick={() => {
						remove(tag.id);
					}}
					title="Remove Tag"
					style={{ cursor: "pointer" }}
				>
					<Trash size={16} />
				</a>
			)}
		</>
	);
}
// COLOUR PICKER

function TagColourPicker({
	value,
	enabled,
	onChange,
}: {
	value: Accessor<TagColor | null>;
	enabled: Accessor<boolean>;
	onChange: (value: TagColor | null) => void;
}) {
	const [isOpen, setIsOpen] = createSignal(false);

	function togglePopup() {
		if (enabled()) {
			setIsOpen(!isOpen());
		}
	}

	return (
		<div style="position: relative; display: inline-block;">
			{/* Display Current Selected Color */}
			<button
				style={{
					background: "var(--bg-alt)",
					border: "1px solid var(--border)",
					padding: "5px",
					"border-radius": "5px",
					"font-size": "14px",
					cursor: enabled() ? "pointer" : "text",
					display: "flex",
					"align-items": "center",
					gap: "5px",
					color: "var(--fg)",
					width: "100%",
				}}
				onClick={togglePopup}
				disabled={!enabled()}
			>
				{value() ? (
					<TagBadge colour={value} name={() => value() ?? "None"} />
				) : (
					<span style="color: var(--fg-muted); font-size: small; height: 21px; line-height: 21px;">Select Colour</span>
				)}
				{isOpen() ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
			</button>

			{/* Popup List */}
			{isOpen() && (
				<div
					style={{
						position: "absolute",
						top: "calc(100% + 5px)",
						left: 0,
						background: "var(--bg-alt)",
						border: "1px solid var(--border)",
						"border-radius": "5px",
						"box-shadow": "0 2px 5px rgba(0, 0, 0, 0.2)",
						padding: "5px",
						"flex-wrap": "wrap",
						"z-index": 1000,
						display: "grid",
						"grid-template-columns": "1fr 1fr 1fr",
						gap: "5px",
					}}
				>
					<For each={Object.keys(TAG_COLOURS) as TagColor[]}>
						{(name) => (
							<button
								onClick={() => {
									onChange(name);
								}}
								style={{ background: "none", border: "none", padding: "0", font: "inherit", cursor: "pointer" }}
							>
								<TagBadge name={() => name} colour={() => name} />
							</button>
						)}
					</For>
					<button
						onClick={() => {
							onChange(null);
						}}
						style={{ background: "none", border: "none", padding: "0", font: "inherit", cursor: "pointer" }}
					>
						<TagBadge name={() => "None"} colour={() => null} />
					</button>
				</div>
			)}
		</div>
	);
}

export function TagBadge({
	name,
	colour,
	onRemove,
}: {
	name: Accessor<string>;
	colour: Accessor<TagColor | null>;
	onRemove?: () => void;
}) {
	const config = () => {
		const c = colour();
		return c ? TAG_COLOURS[c] : null;
	};

	return (
		<div
			style={{
				background: config()?.colour ?? "none",
				color: config()?.text ?? "var(--fg-muted)",
				border: `1px solid ${config()?.border ?? "var(--border)"}`,
			}}
			class="tag-badge"
		>
			{name()}
			{onRemove && (
				<div onClick={onRemove} class="row row-sm">
					<X size={16} />
				</div>
			)}
		</div>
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
