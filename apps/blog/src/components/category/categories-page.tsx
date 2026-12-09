import IslandBoundary from "@/lib/island-boundary";
import { getBrowserClient } from "@devpad/core/ui/client";
import type { Category as SchemaCategory } from "@devpad/schema/blog";
import { Banner, Button, buildTree, Empty, Fieldset, Spinner, Tree } from "@f0rbit/ui";
import { type Component, createMemo, createResource, createSignal, Show } from "solid-js";
import { unwrap } from "@/lib/client";
import { run_task } from "@/lib/run-task";
import CategoryForm from "./category-form";

type Category = Pick<SchemaCategory, "id" | "name" | "parent">;

type CategoryNode = {
	name: string;
	parent: string | null;
	children?: CategoryNode[];
};

type Props = {
	initialCategories?: Category[];
};

const flattenTree = (nodes: CategoryNode[], id = 1): Category[] =>
	nodes.flatMap((n, i) => [
		{ id: id + i, name: n.name, parent: n.parent },
		...flattenTree(n.children ?? [], id + i + 100),
	]);

const fetchCategories = async (): Promise<Category[]> => {
	if (typeof window === "undefined") {
		return [];
	}
	const data = unwrap(await getBrowserClient().blog.categories.tree());
	return flattenTree(data.categories);
};

const IconPlus = () => (
	<svg
		xmlns="http://www.w3.org/2000/svg"
		width={16}
		height={16}
		viewBox="0 0 24 24"
		fill="none"
		stroke="currentColor"
		stroke-width="2"
		stroke-linecap="round"
		stroke-linejoin="round"
	>
		<path d="M5 12h14" />
		<path d="M12 5v14" />
	</svg>
);

const IconMinus = () => (
	<svg
		xmlns="http://www.w3.org/2000/svg"
		width={16}
		height={16}
		viewBox="0 0 24 24"
		fill="none"
		stroke="currentColor"
		stroke-width="2"
		stroke-linecap="round"
		stroke-linejoin="round"
	>
		<path d="M5 12h14" />
	</svg>
);

const CategoriesPageContent: Component<Props> = (props) => {
	const [fetchTrigger, setFetchTrigger] = createSignal(0);
	const [categories] = createResource(
		() => {
			const trigger = fetchTrigger();
			// Skip initial fetch if we have SSR data, but always fetch on trigger > 0
			if (trigger === 0 && props.initialCategories && props.initialCategories.length > 0) {
				return null;
			}
			return trigger;
		},
		fetchCategories,
		{ initialValue: props.initialCategories ?? [] },
	);
	const [error, setError] = createSignal<string | null>(null);
	const [defaultParent, setDefaultParent] = createSignal("root");
	const [formHighlighted, setFormHighlighted] = createSignal(false);

	const refreshCategories = () => setFetchTrigger((n) => n + 1);

	const handleDelete = async (name: string) => {
		if (!confirm(`Delete the category "${name}"? This can't be undone.`)) return;
		setError(null);
		try {
			unwrap(await getBrowserClient().blog.categories.delete(encodeURIComponent(name)));
			refreshCategories();
		} catch (cause) {
			console.error("[categories] delete failed:", cause);
			setError("The category wasn't deleted.");
		}
	};

	const treeNodes = createMemo(() => {
		const cats = categories();
		const items = cats.map((c) => ({
			id: c.name,
			label: c.name,
			parentId: c.parent === "root" ? null : c.parent,
		}));
		return buildTree(items);
	});

	const handleCreate = async (data: { name: string; parent: string }) => {
		setError(null);
		try {
			unwrap(await getBrowserClient().blog.categories.create(data));
			refreshCategories();
		} catch (cause) {
			console.error("[categories] create failed:", cause);
			setError("The category wasn't created.");
		}
	};

	const selectParentForAdd = (parentName: string) => {
		setDefaultParent(parentName);
		setFormHighlighted(true);
		setTimeout(() => setFormHighlighted(false), 1500);
	};

	return (
		<div class="stack stack-lg">
			<Show when={error()}>
				{(message) => (
					<Banner tone="error" title="couldn't change categories">
						{message()}
					</Banner>
				)}
			</Show>

			<Show when={categories.loading}>
				<Spinner size="sm" />
			</Show>

			<Show when={categories.error !== undefined}>
				<Banner tone="error" title="couldn't load categories">
					Reload the page to try again.
				</Banner>
			</Show>

			<Show when={categories()} keyed>
				{(cats) => (
					<>
						<Fieldset legend="hierarchy" count={cats.length}>
							<Show
								when={treeNodes().length > 0}
								fallback={<Empty size="sm" title="no categories yet" description="Posts without one go under root." />}
							>
								<Tree
									nodes={treeNodes()}
									class="category-tree"
									showGuides
									defaultExpanded
									renderActions={(node) => (
										<>
											<Button
												variant="ghost"
												icon
												size="sm"
												onClick={() => {
													selectParentForAdd(node.id);
												}}
												label={`add a category under ${node.label}`}
											>
												<IconPlus />
											</Button>
											{node.id !== "root" && (
												<Button
													variant="ghost"
													icon
													size="sm"
													onClick={() => {
														run_task(handleDelete(node.id), { component: "categories-page", action: "delete" });
													}}
													label={`delete ${node.label}`}
												>
													<IconMinus />
												</Button>
											)}
										</>
									)}
								/>
							</Show>
						</Fieldset>

						<CategoryForm
							categories={cats}
							onSubmit={handleCreate}
							defaultParent={defaultParent()}
							highlighted={formHighlighted()}
						/>
					</>
				)}
			</Show>
		</div>
	);
};

export default function CategoriesPage(props: Props) {
	return (
		<IslandBoundary component="CategoriesPage">
			<CategoriesPageContent {...props} />
		</IslandBoundary>
	);
}
