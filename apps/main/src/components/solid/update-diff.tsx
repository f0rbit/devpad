import IslandBoundary from "@/components/solid/pipelines/island-boundary";
import { getBrowserClient } from "@devpad/core/ui/client";
import type { TaskWithDetails as Task, UpdateAction, UpdateData } from "@devpad/schema";
import ChevronDown from "lucide-solid/icons/chevron-down";
import ChevronUp from "lucide-solid/icons/chevron-up";
import Save from "lucide-solid/icons/save";
import Trash from "lucide-solid/icons/trash";
import { createSignal, For } from "solid-js";
import { buildCodeContext, formatCodeLocation } from "@/utils/code-utils";
import { log } from "@/lib/pulse";
import { run_task } from "@/lib/run-task";

type Props = {
	items: UpdateData[];
	tasks: Record<string, Task>; //key is codebase_tasks.id
	project_id: string;
	update_id: number;
};

const ACTIONS = {
	SAME: ["CONFIRM", "UNLINK"],
	MOVE: ["CONFIRM", "UNLINK"],
	UPDATE: ["CONFIRM", "UNLINK"],
	NEW: ["CREATE", "IGNORE"],
	DELETE: ["UNLINK", "COMPLETE", "DELETE"],
} as const;

export function UpdateDiffList(props: Props) {
	return (
		<IslandBoundary component="UpdateDiffList">
			<UpdateDiffListContent {...props} />
		</IslandBoundary>
	);
}

function UpdateDiffListContent({ items, tasks, project_id, update_id }: Props) {
	const deep_copied_items = structuredClone(items);
	const mapped_items = deep_copied_items.map((item) => {
		const task = tasks[item.id];
		return { ...item, task };
	});

	const { same = [], others = [] } = Object.groupBy(mapped_items, (u) =>
		u.type === "SAME" || u.type === "MOVE" ? "same" : "others",
	);

	// Initialize actions state with default actions
	const defaultActions = Object.fromEntries(
		mapped_items.map((item) => [
			item.id,
			ACTIONS[item.type][0], // Default to the 0th action
		]),
	);
	const [actionsState, setActionsState] = createSignal<Record<string, UpdateAction>>(defaultActions);
	const [titles, setTitles] = createSignal<Record<string, string>>({});

	const updateAction = (id: string, action: UpdateAction) => {
		setActionsState((prev) => ({ ...prev, [id]: action }));
	};

	const updateTitle = (id: string, title: string) => {
		setTitles((prev) => {
			prev[id] = title;
			return prev;
		});
	};

	const saveActions = async () => {
		const actions = actionsState();
		// Make the API request here
		const grouped = Object.entries(actions).reduce<Partial<Record<UpdateAction, string[]>>>((acc, [id, action]) => {
			const existing = acc[action];
			if (existing) {
				existing.push(id);
			} else {
				acc[action] = [id];
			}
			return acc;
		}, {});

		try {
			const apiClient = getBrowserClient();
			const result = await apiClient.projects.scan.update(project_id, {
				id: update_id,
				actions: grouped,
				titles: titles(),
				approved: true,
			});
			if (!result.ok) {
				log.error("Failed to save actions", undefined, { error: result.error });
				return;
			}
			location.reload();
		} catch (error) {
			log.error("Failed to save actions", error);
		}
	};

	const ignoreUpdate = async () => {
		try {
			const apiClient = getBrowserClient();
			const result = await apiClient.projects.scan.update(project_id, {
				id: update_id,
				actions: {},
				titles: {},
				approved: true,
			});
			if (!result.ok) {
				log.error("Failed to save actions", undefined, { error: result.error });
				return;
			}
			location.reload();
		} catch (error) {
			log.error("Failed to save actions", error);
		}
	};

	return (
		<div class="stack stack-lg diff-list">
			{same.length > 0 && (
				<details class="boxed">
					<summary class="row row-sm diff-summary">
						<ChevronUp size={16} class="up-arrow" />
						<ChevronDown size={16} class="down-arrow" />
						<span>{same.length} tasks were the same</span>
					</summary>
					<br />
					<div class="stack stack-lg">
						{same.map((item) => (
							<UpdateDiff
								update={item}
								action={actionsState()[item.id]}
								onActionChange={updateAction}
								onTitleChange={updateTitle}
							/>
						))}
					</div>
				</details>
			)}
			{others.length > 0 &&
				others.map((item) => (
					<UpdateDiff
						update={item}
						action={actionsState()[item.id]}
						onActionChange={updateAction}
						onTitleChange={updateTitle}
					/>
				))}
			<hr />
			<div class="row diff-actions">
				<a
					role="button"
					onClick={() => {
						run_task(saveActions(), { component: "update-diff", action: "save" });
					}}
					class="row row-sm"
				>
					<Save size={16} /> save actions
				</a>
				<a
					role="button"
					onClick={() => {
						run_task(ignoreUpdate(), { component: "update-diff", action: "ignore" });
					}}
					class="row row-sm"
				>
					<Trash size={16} /> ignore updates
				</a>
			</div>
		</div>
	);
}

type ItemProps = {
	update: UpdateData & { task?: Task };
	action: UpdateAction;
	onActionChange: (id: string, action: UpdateAction) => void;
	onTitleChange: (id: string, title: string) => void;
};

export function UpdateDiff({ update, action, onActionChange, onTitleChange }: ItemProps) {
	const available_actions = ACTIONS[update.type];
	const { data } = update;

	const title: string | null = update.task?.task.title ?? null;

	// `old`/`new` are nullable (only the side a diff carries is set).
	const path = data.new?.file
		? formatCodeLocation(data.new.file, data.new.line)
		: data.old?.file
			? formatCodeLocation(data.old.file, data.old.line)
			: "unknown:?";

	// Build contexts for old and new code
	const old_context = data.old?.context ? buildCodeContext(data.old.context) : null;
	const new_context = data.new?.context ? buildCodeContext(data.new.context) : null;

	return (
		<div class="stack diff-item">
			<h5 class="row row-sm">
				{/** @idea paid users could "generate" title using AI, could have automatic generation as option */}
				<span>{update.type.toLowerCase()}</span>
				<span> - </span>
				{title ? (
					<span>{title}</span>
				) : (
					<input
						type="text"
						class="input diff-title-input"
						placeholder="enter title"
						onInput={(e) => {
							onTitleChange(update.id, e.currentTarget.value);
						}}
					/>
				)}
			</h5>
			<div class="row row-sm">
				<span>{update.tag}</span> - <code>{path}</code>
			</div>
			<div class="stack diff-lines">
				<div class="item old">
					<code>{data.old?.text ?? ""}</code>
				</div>
				<div class="item new">
					<code>{data.new?.text ?? ""}</code>
				</div>
			</div>
			<div class="diff-body">
				<Context old_context={old_context} new_context={new_context} />
				<div class="button-container row row-sm">
					<For each={available_actions}>
						{(label) => (
							<>
								<input
									type="radio"
									name={update.id}
									id={`${update.id}-${label}`}
									class="diff-action-radio"
									checked={label === action}
									onChange={() => {
										onActionChange(update.id, label);
									}}
								/>
								<label for={`${update.id}-${label}`}>{label.toLowerCase()}</label>
							</>
						)}
					</For>
				</div>
			</div>
		</div>
	);
}

function Context({ old_context, new_context }: { old_context: string | null; new_context: string | null }) {
	const [open, setOpen] = createSignal(false);
	if (!old_context && !new_context) return <></>;

	return (
		<div class="stack stack-lg diff-context" classList={{ "diff-context-open": open() }}>
			<div class="row row-sm diff-context-toggle" onClick={() => setOpen(!open())}>
				<ChevronUp size={16} class="diff-context-closed-icon" />
				<ChevronDown size={16} class="diff-context-open-icon" />
				<span>context</span>
			</div>
			<div class="diff-context-body">
				{old_context && <pre class="astro-code old">{old_context}</pre>}
				{new_context && <pre class="astro-code new">{new_context}</pre>}
			</div>
		</div>
	);
}
