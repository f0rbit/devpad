import { bind_value } from "@devpad/core/ui";
import { getBrowserClient } from "@devpad/core/ui/client";
import type { PipelineAnalysisTemplate } from "@devpad/schema";
import { try_catch } from "@f0rbit/corpus";
import {
	Banner,
	Button,
	FormField,
	Input,
	Modal,
	ModalBody,
	ModalFooter,
	ModalHeader,
	ModalTitle,
	Textarea,
} from "@f0rbit/ui";
import { createEffect, createSignal, Show } from "solid-js";
import { run_task } from "@/lib/run-task";
import { format_duration } from "@/utils/time-utils";

type AnalysisTemplateEditorProps = {
	open: boolean;
	mode: "create" | "edit";
	template: PipelineAnalysisTemplate | null;
	owner_id: string;
	onClose: () => void;
	onSaved: (saved: PipelineAnalysisTemplate) => void;
};

const threshold_dsl_string = (raw: unknown): string => {
	if (typeof raw === "string") return raw;
	if (raw === null || raw === undefined) return "";
	const serialized = try_catch(
		() => JSON.stringify(raw),
		(e: unknown) => e,
	);
	return serialized.ok ? serialized.value : "";
};

export default function AnalysisTemplateEditor(props: AnalysisTemplateEditorProps) {
	const [name, setName] = createSignal("");
	const [thresholdDsl, setThresholdDsl] = createSignal("");
	const [windowMs, setWindowMs] = createSignal<number>(600_000);
	const [loading, setLoading] = createSignal(false);
	const [thresholdError, setThresholdError] = createSignal<string | null>(null);
	const [generalError, setGeneralError] = createSignal<string | null>(null);

	createEffect(() => {
		if (props.open) {
			const t = props.template;
			setName(t?.name ?? "");
			setThresholdDsl(threshold_dsl_string(t?.threshold_dsl));
			setWindowMs(t?.window_ms ?? 600_000);
			setThresholdError(null);
			setGeneralError(null);
		}
	});

	const handleSave = async () => {
		setLoading(true);
		setThresholdError(null);
		setGeneralError(null);
		const client = getBrowserClient();

		const saved_optimistic_name = name();

		if (props.mode === "create") {
			const result = await client.pipelines.analysis_templates.create({
				owner_id: props.owner_id,
				name: saved_optimistic_name,
				threshold_dsl: thresholdDsl(),
				window_ms: windowMs(),
			});
			if (!result.ok) {
				const err = result.error;
				if (err.code === "validation_error" && err.message.includes("threshold_dsl")) {
					setThresholdError(err.message);
				} else {
					setGeneralError(err.message);
				}
				setLoading(false);
				return;
			}
			props.onSaved(result.value);
			setLoading(false);
			return;
		}

		const t = props.template;
		if (!t) {
			setGeneralError("missing template reference");
			setLoading(false);
			return;
		}
		const result = await client.pipelines.analysis_templates.update(t.id, {
			owner_id: props.owner_id,
			name: saved_optimistic_name,
			threshold_dsl: thresholdDsl(),
			window_ms: windowMs(),
		});
		if (!result.ok) {
			const err = result.error;
			if (err.code === "validation_error" && err.message.includes("threshold_dsl")) {
				setThresholdError(err.message);
			} else {
				setGeneralError(err.message);
			}
			setLoading(false);
			return;
		}
		props.onSaved(result.value);
		setLoading(false);
	};

	return (
		<Modal open={props.open} onClose={props.onClose}>
			<ModalHeader>
				<ModalTitle>{props.mode === "create" ? "new analysis template" : "edit analysis template"}</ModalTitle>
			</ModalHeader>
			<ModalBody>
				<div class="stack stack-sm">
					<Show when={generalError()}>{(message) => <Banner tone="error" title={message()} />}</Show>

					<FormField label="name">
						<Input
							placeholder="e.g. default-analysis"
							value={name()}
							onInput={(e: InputEvent & { currentTarget: HTMLInputElement }) => setName(e.currentTarget.value)}
						/>
					</FormField>

					<FormField
						label="threshold rules"
						description="One rule per line: metric OP value [: pending]. OPs: > < >= <= =."
						error={thresholdError() ?? undefined}
					>
						<Textarea
							class="font-mono"
							ref={bind_value(thresholdDsl)}
							error={thresholdError() !== null}
							onInput={(e: InputEvent & { currentTarget: HTMLTextAreaElement }) =>
								setThresholdDsl(e.currentTarget.value)
							}
							rows={12}
						/>
					</FormField>

					<FormField label="window (ms)" description={`Analysis window: ${format_duration(windowMs())}.`}>
						<Input
							type="number"
							value={String(windowMs())}
							onInput={(e: InputEvent & { currentTarget: HTMLInputElement }) => {
								const n = Number.parseInt(e.currentTarget.value, 10);
								if (Number.isInteger(n) && n > 0) setWindowMs(n);
							}}
						/>
					</FormField>
				</div>
			</ModalBody>
			<ModalFooter>
				<Button variant="ghost" onClick={props.onClose}>
					cancel
				</Button>
				<Button
					variant="primary"
					onClick={() => {
						run_task(handleSave(), { component: "analysis-template-editor", action: "save" });
					}}
					disabled={loading() || name().trim() === "" || thresholdDsl().trim() === ""}
				>
					{loading() ? "saving..." : props.mode === "create" ? "create" : "save"}
				</Button>
			</ModalFooter>
		</Modal>
	);
}
