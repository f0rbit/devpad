import IslandBoundary from "@/components/solid/pipelines/island-boundary";
import { bind_value } from "@devpad/core/ui";
import { getBrowserClient } from "@devpad/core/ui/client";
import { Banner, Button, Section, Textarea } from "@f0rbit/ui";
import Pencil from "lucide-solid/icons/pencil";
import RotateCcw from "lucide-solid/icons/rotate-ccw";
import Save from "lucide-solid/icons/save";
import X from "lucide-solid/icons/x";
import { remark } from "remark";
import remarkHtml from "remark-html";
import { createSignal, Show } from "solid-js";
import GithubIcon from "@/components/solid/github-icon";
import { LoadingIndicator, type LoadingState } from "@/components/solid/loading-indicator";
import { run_task } from "@/lib/run-task";

type Props = {
	project_id: string;
	initial: string;
	/** The specification already rendered to HTML server-side, so the first paint never flashes the empty state. */
	initial_html: string;
	has_github: boolean;
};

export default function SpecificationEditor(props: Props) {
	return (
		<IslandBoundary component="SpecificationEditor">
			<SpecificationEditorContent {...props} />
		</IslandBoundary>
	);
}

/** Markdown → HTML, the same pipeline the docs page runs server-side for `initial_html`. */
export async function render_specification(md: string): Promise<string> {
	const processed = await remark().use(remarkHtml).process(md);
	return processed.toString();
}

function SpecificationEditorContent(props: Props) {
	const [current, setCurrent] = createSignal(props.initial);
	const [isEditing, setIsEditing] = createSignal(false);
	const [markdown, setMarkdown] = createSignal(props.initial);
	const [parsedMarkdown, setParsedMarkdown] = createSignal(props.initial_html);
	const [error, setError] = createSignal("");
	const [fetching, setFetching] = createSignal<LoadingState>("idle");
	const [saving, setSaving] = createSignal<LoadingState>("idle");

	const fetchSpecification = async () => {
		setError("");
		setSaving("idle");
		setFetching("loading");
		const result = await getBrowserClient().projects.specification(props.project_id);
		if (!result.ok) {
			setError(result.error.message);
			setFetching("error");
			return;
		}
		setMarkdown(result.value);
		setFetching("success");
		setTimeout(() => {
			setFetching("idle");
		}, 1500);
	};

	const save = async () => {
		setError("");
		setSaving("loading");
		setFetching("idle");
		const result = await getBrowserClient().projects.update(props.project_id, { specification: markdown() });
		if (!result.ok) {
			setError(result.error.message);
			setSaving("error");
			return;
		}
		setSaving("success");
		setCurrent(markdown());
		setTimeout(() => {
			setSaving("idle");
		}, 1500);
	};

	const resetMarkdown = () => {
		setError("");
		setSaving("idle");
		setFetching("idle");
		setMarkdown(current());
	};

	const parseMarkdown = async (md: string) => {
		const html = await render_specification(md).catch((err: unknown) => {
			setError(err instanceof Error ? err.message : String(err));
			return null;
		});
		if (html !== null) setParsedMarkdown(html);
	};

	const exitEditing = () => {
		setError("");
		setIsEditing(false);
		run_task(parseMarkdown(current()), { component: "specification-editor", action: "parse" });
		setMarkdown(current());
	};

	const editAction = (
		<Button variant="ghost" size="sm" class="edit" onClick={() => setIsEditing(true)}>
			<Pencil size={14} />
			edit
		</Button>
	);

	const emptyNote = (
		<p class="text-sm text-faint">
			No specification yet. {props.has_github ? "Edit to write one, or fetch the repo's README." : "Edit to write one."}
		</p>
	);

	return (
		<div class="specification-editor">
			<Show
				when={isEditing()}
				fallback={
					<Section title="specification" actions={editAction} empty={emptyNote}>
						<Show when={parsedMarkdown().trim() !== ""}>
							<div class="prose" innerHTML={parsedMarkdown()} />
						</Show>
					</Section>
				}
			>
				<Section title="specification">
					<div class="stack stack-sm">
						<div class="row row-sm specification-editor-controls">
							<Button
								variant="primary"
								size="sm"
								onClick={() => {
									run_task(save(), { component: "specification-editor", action: "save" });
								}}
							>
								<LoadingIndicator state={saving} idle={<Save size={14} />} />
								save
							</Button>
							<Show when={props.has_github}>
								<Button
									variant="secondary"
									size="sm"
									onClick={() => {
										run_task(fetchSpecification(), { component: "specification-editor", action: "fetch" });
									}}
								>
									<LoadingIndicator state={fetching} idle={<GithubIcon size={14} />} />
									fetch README
								</Button>
							</Show>
							<Button variant="ghost" size="sm" onClick={resetMarkdown}>
								<RotateCcw size={14} />
								reset
							</Button>
							<Button variant="ghost" size="sm" class="specification-editor-exit" onClick={exitEditing}>
								<X size={14} />
								close
							</Button>
						</div>
						<Show when={error()}>
							<Banner tone="error" size="compact">
								{error()}
							</Banner>
						</Show>
						<Textarea
							class="specification-editor-input"
							ref={bind_value(markdown)}
							rows={30}
							onInput={(e) => setMarkdown(e.currentTarget.value)}
						/>
					</div>
				</Section>
			</Show>
		</div>
	);
}
