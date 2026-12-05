// SpecificationEditor.jsx

import IslandBoundary from "@/components/solid/pipelines/island-boundary";
import { getBrowserClient } from "@devpad/core/ui/client";
import Pencil from "lucide-solid/icons/pencil";
import RotateCcw from "lucide-solid/icons/rotate-ccw";
import Save from "lucide-solid/icons/save";
import X from "lucide-solid/icons/x";
import { remark } from "remark";
import remarkHtml from "remark-html";
import { createEffect, createSignal } from "solid-js";
import GithubIcon from "@/components/solid/github-icon";
import { LoadingIndicator, type LoadingState } from "@/components/solid/loading-indicator";
import { run_task } from "@/lib/run-task";

type Props = {
	project_id: string;
	initial: string;
	has_github: boolean;
};

export default function SpecificationEditor(props: Parameters<typeof SpecificationEditorContent>[0]) {
	return (
		<IslandBoundary component="SpecificationEditor">
			<SpecificationEditorContent {...props} />
		</IslandBoundary>
	);
}

const SpecificationEditorContent = ({ project_id, initial, has_github }: Props) => {
	const [current, setCurrent] = createSignal(initial);
	const [isEditing, setIsEditing] = createSignal(false);
	const [markdown, setMarkdown] = createSignal(initial);
	const [parsedMarkdown, setParsedMarkdown] = createSignal("");
	const [error, setError] = createSignal("");
	const [fetching, setFetching] = createSignal<LoadingState>("idle");
	const [saving, setSaving] = createSignal<LoadingState>("idle");

	const fetchSpecification = async () => {
		setError("");
		setSaving("idle");
		setFetching("loading");
		try {
			const apiClient = getBrowserClient();
			const result = await apiClient.projects.specification(project_id);
			if (!result.ok) throw new Error(result.error.message);
			setMarkdown(result.value);
			setFetching("success");
			setTimeout(() => {
				setFetching("idle");
			}, 1500);
		} catch (err) {
			setError((err as Error).message);
			setFetching("error");
		}
	};

	const save = async () => {
		setError("");
		setSaving("loading");
		setFetching("idle");
		try {
			const apiClient = getBrowserClient();
			const result = await apiClient.projects.update(project_id, {
				specification: markdown(),
			});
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
		} catch (err) {
			setError((err as Error).message);
			setSaving("error");
		}
	};

	const resetMarkdown = () => {
		setError("");
		setSaving("idle");
		setFetching("idle");
		setMarkdown(current());
	};

	const exitEditing = () => {
		setError("");
		resetMarkdown();
		setIsEditing(false);
	};

	const parseMarkdown = async (md: string) => {
		try {
			const processed = await remark().use(remarkHtml).process(md);
			setParsedMarkdown(processed.toString());
		} catch (err) {
			setError((err as Error).message);
		}
	};

	// Parse markdown when editing is turned off
	createEffect(() => {
		if (!isEditing()) {
			run_task(parseMarkdown(markdown()), { component: "specification-editor", action: "parse" });
		}
	}, isEditing);

	return (
		<div class="specification-editor">
			{isEditing() ? (
				<>
					<div class="controls">
						<a
							role="button"
							onClick={() => {
								run_task(save(), { component: "specification-editor", action: "save" });
							}}
						>
							<LoadingIndicator state={saving} idle={<Save size={16} />} />
							save
						</a>
						{has_github && (
							<a
								role="button"
								onClick={() => {
									run_task(fetchSpecification(), { component: "specification-editor", action: "fetch" });
								}}
							>
								<LoadingIndicator state={fetching} idle={<GithubIcon size={16} />} />
								fetch
							</a>
						)}
						<a role="button" onClick={resetMarkdown}>
							<RotateCcw size={16} />
							reset
						</a>
						<div style={{ flex: 1 }} />
						<a role="button" onClick={exitEditing}>
							<X size={16} style="margin-right: -3px;" />
							<span>exit</span>
						</a>
					</div>
					{error() && <p style={{ color: "var(--error-fg)" }}>{error()}</p>}
					<textarea
						value={markdown()}
						rows={50}
						onInput={(e) => setMarkdown(e.target.value)}
						style={{ width: "100%", "font-family": "monospace", "font-size": "medium" }}
					/>
				</>
			) : (
				<>
					<a role="button" class="edit row row-sm" onClick={() => setIsEditing(true)}>
						<Pencil size={16} />
						edit
					</a>
					<div innerHTML={parsedMarkdown()} />
				</>
			)}
		</div>
	);
};
