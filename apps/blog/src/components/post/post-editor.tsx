import IslandBoundary from "@/lib/island-boundary";
import { EditorShell, type EditorField, type EditorTab } from "@devpad/core/ui";
import { getBrowserClient } from "@devpad/core/ui/client";
import { Banner, Button, ChipInput, Input, Select, Textarea } from "@f0rbit/ui";
import type { Component } from "solid-js";
import { createSignal, For, onMount, Show, untrack } from "solid-js";
import { run_task } from "@/lib/run-task";
import { unwrap } from "../../lib/client";
import { date } from "../../lib/date-utils";
import { form } from "../../lib/form-utils";
import PostPreview from "./post-preview";
import ProjectSelector from "./project-selector";

type Format = "md" | "adoc";

type Post = {
	id: number;
	uuid: string;
	slug: string;
	title: string;
	content: string;
	description?: string;
	format: Format;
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
	format: Format;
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
};

const FORMATS: { value: Format; label: string }[] = [
	{ value: "md", label: "markdown" },
	{ value: "adoc", label: "asciidoc" },
];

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

const createPost = async (data: PostFormData) => {
	const post = unwrap(
		await getBrowserClient().blog.posts.create({
			...data,
			publish_at: data.publish_at ?? undefined,
		}),
	);
	window.location.href = `/posts/${post.slug}`;
};

const updatePost = async (uuid: string, previous_slug: string, data: PostFormData) => {
	const post = unwrap(await getBrowserClient().blog.posts.update(uuid, data));
	if (post.slug !== previous_slug) window.location.href = `/posts/${post.slug}`;
};

/**
 * Solid skips property writes while hydrating and SSR renders `value` as an attribute,
 * which a <textarea> ignores — so an SSR'd body would hydrate empty (and save empty).
 * Write the value directly once the node exists.
 */
const hydrateValue = (value: () => string) => (el: HTMLTextAreaElement) => {
	el.value = untrack(value);
};

const PostEditorContent: Component<PostEditorProps> = (props) => {
	const [title, setTitle] = createSignal(props.post?.title ?? "");
	const [slug, setSlug] = createSignal(props.post?.slug ?? "");
	const [content, setContent] = createSignal(props.post?.content ?? "");
	const [description, setDescription] = createSignal(props.post?.description ?? "");
	const [format, setFormat] = createSignal<Format>(props.post?.format ?? "md");
	const [category, setCategory] = createSignal(props.post?.category ?? "root");
	const [tags, setTags] = createSignal<string[]>(props.post?.tags ?? []);
	const [projectIds, setProjectIds] = createSignal<string[]>(props.post?.project_ids ?? props.initialProjectIds ?? []);
	const [publishAt, setPublishAt] = createSignal<Date | null>(
		props.post?.publish_at ? new Date(props.post.publish_at) : null,
	);
	const [categories, setCategories] = createSignal<Category[]>(props.categories);
	const [savedAt, setSavedAt] = createSignal(props.post?.updated_at ?? null);

	const formState = form.create();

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

	const loadCategories = async () => {
		if (props.categories.length > 0) return;
		try {
			const data = unwrap(await getBrowserClient().blog.categories.tree());
			setCategories(flattenCategoryTree(data.categories));
		} catch (e) {
			console.error("[PostEditor] Failed to fetch categories:", e);
		}
	};
	onMount(() => {
		run_task(loadCategories(), { component: "post-editor", action: "init" });
	});

	const isEditing = () => !!props.post;

	const handleTitleChange = (newTitle: string) => {
		setTitle(newTitle);
		if (!isEditing() && !slug()) setSlug(generateSlug(newTitle));
	};

	const handleSave = async () => {
		formState.setError(null);
		if (!title().trim()) {
			formState.setError("a title is required");
			return;
		}
		if (!slug().trim()) {
			formState.setError("a slug is required");
			return;
		}

		await formState.handleSubmit(async () => {
			const data = getFormData();
			const post = props.post;
			if (!post) {
				await createPost(data);
				return;
			}
			await updatePost(post.uuid, post.slug, data);
			setSavedAt(new Date().toISOString());
		});
	};

	const otherCategories = () => categories().filter((c) => c.name !== "root");

	const fields: EditorField[] = [
		{
			label: "slug",
			id: "post-slug",
			control: (
				<Input id="post-slug" value={slug()} onInput={(e) => setSlug(e.currentTarget.value)} placeholder="post-slug" />
			),
		},
		{
			label: "category",
			id: "post-category",
			control: (
				<Select id="post-category" onChange={(e) => setCategory(e.currentTarget.value)}>
					<option value="root" selected={category() === "root"}>
						root
					</option>
					<For each={otherCategories()}>
						{(c) => (
							<option value={c.name} selected={category() === c.name}>
								{c.parent ? `${c.parent}/${c.name}` : c.name}
							</option>
						)}
					</For>
				</Select>
			),
		},
		{
			label: "format",
			id: "post-format",
			control: (
				<Select
					id="post-format"
					onChange={(e) => {
						const next = FORMATS.find((f) => f.value === e.currentTarget.value);
						if (next) setFormat(next.value);
					}}
				>
					<For each={FORMATS}>
						{(f) => (
							<option value={f.value} selected={format() === f.value}>
								{f.label}
							</option>
						)}
					</For>
				</Select>
			),
		},
		{
			label: "publish at",
			id: "post-publish-at",
			control: (
				<Input
					id="post-publish-at"
					type="datetime-local"
					value={formatDateForInput(publishAt())}
					onInput={(e) => {
						const value = e.currentTarget.value;
						setPublishAt(value ? new Date(value) : null);
					}}
				/>
			),
		},
		{
			label: "description",
			id: "post-description",
			wide: true,
			control: (
				<Input
					id="post-description"
					value={description()}
					onInput={(e) => setDescription(e.currentTarget.value)}
					placeholder="one line on what this post is about"
				/>
			),
		},
		{
			label: "tags",
			wide: true,
			control: (
				<ChipInput
					value={tags()}
					onChange={setTags}
					transform={(s) => s.trim().toLowerCase()}
					placeholder="add tag…"
					layout="below"
				/>
			),
		},
		{
			label: "projects",
			wide: true,
			control: <ProjectSelector selectedIds={projectIds()} onChange={setProjectIds} initialProjects={props.projects} />,
		},
	];

	const tabs: EditorTab[] = [
		{
			value: "write",
			label: "write",
			content: (
				<Textarea
					ref={hydrateValue(content)}
					class="post-editor-body"
					aria-label="post content"
					placeholder="write your content…"
					value={content()}
					onInput={(e) => setContent(e.currentTarget.value)}
				/>
			),
		},
		{
			value: "preview",
			label: "preview",
			content: <PostPreview content={content()} format={format()} />,
		},
	];

	const status = (
		<Show when={savedAt()} keyed fallback={isEditing() ? undefined : "new post · not saved yet"}>
			{(at) => `last saved ${date.relative(at)}`}
		</Show>
	);

	const history = (
		<Show when={props.post}>{(post) => <a href={`/posts/${post().uuid}/versions`}>view history →</a>}</Show>
	);

	const error = (
		<Show when={formState.error()}>
			<Banner tone="error" title="couldn't save the post">
				{formState.error()}
			</Banner>
		</Show>
	);

	const actions = (
		<Button
			variant="primary"
			onClick={() => {
				run_task(handleSave(), { component: "post-editor", action: "save" });
			}}
			disabled={formState.submitting()}
			loading={formState.submitting()}
		>
			{isEditing() ? "update" : "create"}
		</Button>
	);

	return (
		<EditorShell
			title={title()}
			onTitleInput={handleTitleChange}
			titleLabel="post title"
			titlePlaceholder="post title…"
			fields={fields}
			status={status}
			statusAside={history}
			actions={actions}
			error={error}
			tabs={tabs}
		/>
	);
};

export default function PostEditor(props: PostEditorProps) {
	return (
		<IslandBoundary component="PostEditor">
			<PostEditorContent {...props} />
		</IslandBoundary>
	);
}
