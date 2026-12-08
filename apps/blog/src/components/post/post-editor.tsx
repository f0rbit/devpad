import IslandBoundary from "@/lib/island-boundary";
import { getBrowserClient } from "@devpad/core/ui/client";
import { Button, ChipInput } from "@f0rbit/ui";
import type { Component } from "solid-js";
import { createSignal, For, onMount, Show } from "solid-js";
import { run_task } from "@/lib/run-task";
import { unwrap } from "../../lib/client";
import { date } from "../../lib/date-utils";
import { form } from "../../lib/form-utils";
import PostPreview from "./post-preview";
import ProjectSelector from "./project-selector";

type Post = {
	id: number;
	uuid: string;
	slug: string;
	title: string;
	content: string;
	description?: string;
	format: "md" | "adoc";
	category: string;
	tags: string[];
	project_ids?: string[];
	publish_at: string | null;
	updated_at?: string;
};

type Category = {
	name: string;
	parent: string | null;
};

type PostFormData = {
	slug: string;
	title: string;
	content: string;
	description?: string;
	format: "md" | "adoc";
	category: string;
	tags: string[];
	project_ids: string[];
	publish_at: Date | null;
};

type Project = {
	id: string;
	name: string;
	description: string | null;
	icon_url?: string | null;
};

type PostEditorProps = {
	post?: Post;
	categories: Category[];
	projects?: Project[];
	initialProjectIds?: string[];
	onSave?: (data: PostFormData) => Promise<void>;
	onFormReady?: (getFormData: () => PostFormData) => void;
};

const generateSlug = (title: string): string =>
	title
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-|-$/g, "");

const pad = (n: number) => n.toString().padStart(2, "0");

const formatDateForInput = (d: Date | null): string => {
	if (!d) return "";
	return `${String(d.getFullYear())}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

type CategoryNode = Category & { children?: CategoryNode[] };

const flattenCategoryTree = (nodes: CategoryNode[]): Category[] =>
	nodes.flatMap((n) => [{ name: n.name, parent: n.parent }, ...flattenCategoryTree(n.children ?? [])]);

const saveNewPost = async (data: PostFormData) => {
	const post = unwrap(
		await getBrowserClient().blog.posts.create({
			slug: data.slug,
			title: data.title,
			content: data.content,
			description: data.description,
			format: data.format,
			category: data.category,
			tags: data.tags,
			project_ids: data.project_ids,
			publish_at: data.publish_at ?? undefined,
		}),
	);

	window.location.href = `/posts/${post.slug}`;
};

const PostEditorContent: Component<PostEditorProps> = (props) => {
	const [title, setTitle] = createSignal(props.post?.title ?? "");
	const [slug, setSlug] = createSignal(props.post?.slug ?? "");
	const [content, setContent] = createSignal(props.post?.content ?? "");
	const [description, setDescription] = createSignal(props.post?.description ?? "");
	const [format, setFormat] = createSignal<"md" | "adoc">(props.post?.format ?? "md");
	const [category, setCategory] = createSignal(props.post?.category ?? "root");
	const [tags, setTags] = createSignal<string[]>(props.post?.tags ?? []);
	const [projectIds, setProjectIds] = createSignal<string[]>(props.post?.project_ids ?? props.initialProjectIds ?? []);
	const [publishAt, setPublishAt] = createSignal<Date | null>(
		props.post?.publish_at ? new Date(props.post.publish_at) : null,
	);
	const [categories, setCategories] = createSignal<Category[]>(props.categories);

	const formState = form.create();
	const [activeTab, setActiveTab] = createSignal<"write" | "preview">("write");

	// Expose form data getter for external save button
	const getFormData = (): PostFormData => ({
		slug: slug(),
		title: title(),
		content: content(),
		description: description() || undefined,
		format: format(),
		category: category(),
		tags: tags(),
		project_ids: projectIds(),
		publish_at: publishAt(),
	});

	// Fetch categories on mount if not provided, and notify parent that form is ready
	const initPostEditor = async () => {
		// Notify parent that form is ready (for external save button)
		if (props.onFormReady) {
			props.onFormReady(getFormData);
		}
		const win = window as Window & { postEditorReady?: (fn: typeof getFormData) => void };
		if (win.postEditorReady) {
			win.postEditorReady(getFormData);
		}

		// Fetch categories if not provided
		if (props.categories.length > 0) return;
		try {
			const data = unwrap(await getBrowserClient().blog.categories.tree());
			const flatCategories = flattenCategoryTree(data.categories);
			setCategories(flatCategories);
		} catch (e) {
			console.error("[PostEditor] Failed to fetch categories:", e);
		}
	};
	onMount(() => {
		run_task(initPostEditor(), { component: "post-editor", action: "init" });
	});

	const isEditing = () => !!props.post;

	const handleTitleChange = (newTitle: string) => {
		setTitle(newTitle);
		if (!isEditing() && !slug()) {
			setSlug(generateSlug(newTitle));
		}
	};

	const handlePublishAtChange = (value: string) => {
		if (!value) {
			setPublishAt(null);
		} else {
			setPublishAt(new Date(value));
		}
	};

	const handleSave = async () => {
		formState.setError(null);
		if (!title().trim()) {
			formState.setError("Title is required");
			return;
		}
		if (!slug().trim()) {
			formState.setError("Slug is required");
			return;
		}

		await formState.handleSubmit(async () => {
			const data = getFormData();
			if (props.onSave) {
				await props.onSave(data);
			} else if (!props.post) {
				await saveNewPost(data);
			}
		});
	};

	return (
		<div class="post-editor">
			<Show when={formState.error()}>
				<div
					style={{
						padding: "0.5rem 0.75rem",
						background: "var(--error-bg)",
						border: "1px solid var(--error-border)",
						"border-radius": "4px",
					}}
				>
					{formState.error()}
				</div>
			</Show>

			{/* Title + Metadata section with border */}
			<div class="post-editor__header">
				<input
					type="text"
					class="post-editor__title-input"
					placeholder="Post title..."
					value={title()}
					onInput={(e) => {
						handleTitleChange(e.currentTarget.value);
					}}
				/>

				{/* Metadata grid */}
				<div class="post-editor__metadata">
					<div class="post-editor__field">
						<label>Slug</label>
						<input type="text" value={slug()} onInput={(e) => setSlug(e.currentTarget.value)} placeholder="post-slug" />
					</div>

					<div class="post-editor__field">
						<label>Category</label>
						<select value={category()} onChange={(e) => setCategory(e.currentTarget.value)}>
							<option value="root">root</option>
							<For each={categories().filter((c) => c.name !== "root")}>
								{(c) => <option value={c.name}>{c.parent ? `${c.parent}/${c.name}` : c.name}</option>}
							</For>
						</select>
					</div>

					<div class="post-editor__field">
						<label>Format</label>
						<select value={format()} onChange={(e) => setFormat(e.currentTarget.value as "md" | "adoc")}>
							<option value="md">Markdown</option>
							<option value="adoc">AsciiDoc</option>
						</select>
					</div>

					<div class="post-editor__field">
						<label>Publish at</label>
						<input
							type="datetime-local"
							value={formatDateForInput(publishAt())}
							onInput={(e) => {
								handlePublishAtChange(e.currentTarget.value);
							}}
						/>
					</div>

					<div class="post-editor__field post-editor__field--wide">
						<label>Description</label>
						<input
							type="text"
							value={description()}
							onInput={(e) => setDescription(e.currentTarget.value)}
							placeholder="Brief description..."
						/>
					</div>

					<div class="post-editor__field post-editor__field--wide">
						<label>Tags</label>
						<ChipInput
							value={tags()}
							onChange={setTags}
							transform={(s) => s.trim().toLowerCase()}
							placeholder="Add tag..."
							layout="below"
						/>
					</div>

					<div class="post-editor__field post-editor__field--wide">
						<label>Projects</label>
						<ProjectSelector selectedIds={projectIds()} onChange={setProjectIds} initialProjects={props.projects} />
					</div>
				</div>

				{/* Version info - only show when editing existing post */}
				<Show when={isEditing() && props.post?.updated_at} keyed>
					{(updatedAt) => (
						<div class="post-editor__version-info">
							<span class="post-editor__last-saved">Last saved {date.relative(updatedAt)}</span>
							<a href={`/posts/${props.post?.uuid ?? ""}/versions`} class="post-editor__history-link">
								View History →
							</a>
						</div>
					)}
				</Show>

				{/* Actions - show for new posts or when onSave is provided */}
				<Show when={props.onSave || !props.post}>
					<div class="post-editor__actions">
						<Button
							variant="primary"
							onClick={() => {
								run_task(handleSave(), { component: "post-editor", action: "save" });
							}}
							disabled={formState.submitting()}
							loading={formState.submitting()}
						>
							{isEditing() ? "Update" : "Create"}
						</Button>
					</div>
				</Show>
			</div>

			{/* Content editor with tabs - could migrate to @f0rbit/ui Tabs, but keeping custom implementation
			   to preserve SolidJS Show-based conditional rendering and ensure textarea state is maintained */}
			<div class="editor-tabs">
				<button
					type="button"
					class={`blog-editor-tab${activeTab() === "write" ? " blog-editor-tab-active" : ""}`}
					onClick={() => setActiveTab("write")}
				>
					Write
				</button>
				<button
					type="button"
					class={`blog-editor-tab${activeTab() === "preview" ? " blog-editor-tab-active" : ""}`}
					onClick={() => setActiveTab("preview")}
				>
					Preview
				</button>
			</div>

			<Show when={activeTab() === "write"}>
				<textarea
					class="post-editor__content"
					placeholder="Write your content..."
					value={content()}
					onInput={(e) => setContent(e.currentTarget.value)}
				/>
			</Show>

			<Show when={activeTab() === "preview"}>
				<PostPreview content={content()} format={format()} />
			</Show>
		</div>
	);
};

export default function PostEditor(props: PostEditorProps) {
	return (
		<IslandBoundary component="PostEditor">
			<PostEditorContent {...props} />
		</IslandBoundary>
	);
}
