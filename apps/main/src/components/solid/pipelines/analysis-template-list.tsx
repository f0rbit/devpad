import IslandBoundary from "@/components/solid/pipelines/island-boundary";
import { getBrowserClient } from "@devpad/core/ui/client";
import type { PipelineAnalysisTemplate } from "@devpad/schema";
import { try_catch } from "@f0rbit/corpus";
import { Banner, Button, DataTable, type DataTableColumn, Empty, Section } from "@f0rbit/ui";
import Pencil from "lucide-solid/icons/pencil";
import Plus from "lucide-solid/icons/plus";
import Trash2 from "lucide-solid/icons/trash-2";
import { createSignal, Show } from "solid-js";
import { run_task } from "@/lib/run-task";
import { format_duration } from "@/utils/time-utils";
import AnalysisTemplateEditor from "./analysis-template-editor";

type AnalysisTemplateListProps = {
	templates: PipelineAnalysisTemplate[];
	owner_id: string;
};

const to_display_string = (raw: unknown): string => {
	if (typeof raw === "string") return raw;
	if (raw === null || raw === undefined) return "";
	const serialized = try_catch(
		() => JSON.stringify(raw),
		(e: unknown) => e,
	);
	return serialized.ok ? serialized.value : "";
};

const threshold_line_count = (raw: unknown): number => {
	const text = to_display_string(raw);
	return text
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l.length > 0 && !l.startsWith("#")).length;
};

export default function AnalysisTemplateList(props: AnalysisTemplateListProps) {
	return (
		<IslandBoundary component="AnalysisTemplateList">
			<AnalysisTemplateListContent {...props} />
		</IslandBoundary>
	);
}

function AnalysisTemplateListContent(props: AnalysisTemplateListProps) {
	const [templates, setTemplates] = createSignal<PipelineAnalysisTemplate[]>(props.templates);
	const [editorOpen, setEditorOpen] = createSignal(false);
	const [editorMode, setEditorMode] = createSignal<"create" | "edit">("create");
	const [editTarget, setEditTarget] = createSignal<PipelineAnalysisTemplate | null>(null);
	const [error, setError] = createSignal<string | null>(null);
	const [deletingId, setDeletingId] = createSignal<string | null>(null);

	const openCreate = () => {
		setEditTarget(null);
		setEditorMode("create");
		setEditorOpen(true);
	};

	const openEdit = (t: PipelineAnalysisTemplate) => {
		setEditTarget(t);
		setEditorMode("edit");
		setEditorOpen(true);
	};

	const handleSaved = (saved: PipelineAnalysisTemplate) => {
		setTemplates((prev) => {
			const idx = prev.findIndex((t) => t.id === saved.id);
			if (idx >= 0) {
				const next = [...prev];
				next[idx] = saved;
				return next;
			}
			return [...prev, saved];
		});
		setEditorOpen(false);
	};

	const handleDelete = async (t: PipelineAnalysisTemplate) => {
		setDeletingId(t.id);
		setError(null);
		const client = getBrowserClient();
		const result = await client.pipelines.analysis_templates.delete(t.id, { owner_id: props.owner_id });
		if (!result.ok) {
			setError(result.error.message);
		} else {
			setTemplates((prev) => prev.filter((x) => x.id !== t.id));
		}
		setDeletingId(null);
	};

	const columns: DataTableColumn<PipelineAnalysisTemplate>[] = [
		{
			key: "name",
			header: "name",
			render: (t) => (
				<span class="font-mono" data-testid="analysis-template-row">
					{t.name}
				</span>
			),
		},
		{ key: "window", header: "window", numeric: true, render: (t) => format_duration(t.window_ms) },
		{
			key: "thresholds",
			header: "rules",
			numeric: true,
			render: (t) => String(threshold_line_count(t.threshold_dsl)),
		},
		{
			key: "actions",
			header: <span class="sr-only">actions</span>,
			label: "actions",
			align: "right",
			render: (t) => (
				<div class="row row-sm row-end">
					<Button
						size="sm"
						variant="ghost"
						onClick={() => {
							openEdit(t);
						}}
						data-testid="analysis-template-edit"
					>
						<Pencil size={14} /> edit
					</Button>
					<Button
						size="sm"
						variant="ghost"
						tone="error"
						disabled={deletingId() === t.id}
						onClick={() => {
							run_task(handleDelete(t), { component: "analysis-template-list", action: "delete" });
						}}
						data-testid="analysis-template-delete"
					>
						<Trash2 size={14} /> {deletingId() === t.id ? "deleting…" : "delete"}
					</Button>
				</div>
			),
		},
	];

	// Section reads `actions` more than once; build the slot once (AGENTS.md, "Slot props read twice").
	const create_button = (
		<Button variant="primary" size="sm" onClick={openCreate} data-testid="analysis-template-create">
			<Plus size={16} /> new template
		</Button>
	);

	return (
		<div class="stack stack-sm">
			<Section title="analysis templates" level={3} actions={create_button}>
				<div class="stack stack-sm">
					<Show when={error()}>{(message) => <Banner tone="error" title={message()} />}</Show>
					<Show
						when={templates().length > 0}
						fallback={
							<Empty
								size="sm"
								title="no analysis templates"
								description="Analysis gates need a template to evaluate metrics. Create one to gate stage transitions on pulse verdicts."
							/>
						}
					>
						<DataTable
							label="analysis templates"
							data-testid="analysis-template-table"
							rows={templates()}
							rowKey={(t) => t.id}
							columns={columns}
						/>
					</Show>
				</div>
			</Section>

			<AnalysisTemplateEditor
				open={editorOpen()}
				mode={editorMode()}
				template={editTarget()}
				owner_id={props.owner_id}
				onClose={() => setEditorOpen(false)}
				onSaved={handleSaved}
			/>
		</div>
	);
}
