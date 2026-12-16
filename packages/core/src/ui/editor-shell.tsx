/**
 * @module ui/editor-shell
 *
 * House pattern 2 (chromeless-title editor), generalised from blog's
 * post editor: a bordered header holding a chromeless title input, an
 * auto-fit metadata grid (`wide` fields span the row), a hairline status line
 * and a hairline actions row; then optional underline tabs whose panels stay
 * mounted (textarea state survives a tab switch). Styles: `styles/domain.css`.
 */
import { Tab, TabList, TabPanel, Tabs } from "@f0rbit/ui";
import { For, type JSX, Show } from "solid-js";

export type EditorField = {
	label: string;
	/** Associates the label with its control. */
	id?: string;
	/** Span the whole metadata row (descriptions, tags, multi-selects). */
	wide?: boolean;
	/** Faint note beside the label (e.g. lock icon + "from github"). */
	note?: JSX.Element;
	control: JSX.Element;
};

export type EditorTab = {
	value: string;
	label: string;
	content: JSX.Element;
};

export type EditorShellProps = {
	title: string;
	onTitleInput: (value: string) => void;
	titlePlaceholder?: string;
	/** Accessible name for the title input. Default "title". */
	titleLabel?: string;
	/** `id` of the title input, for forms addressed by id. */
	titleId?: string;
	/** `data-testid` of whichever title element renders (input or locked heading). */
	titleTestId?: string;
	/**
	 * Read-only title mode (devpad-inbox D2-A): the title renders as a heading
	 * (`title` is display-only) and `titleLocked` renders beside it as a label
	 * line — e.g. lock icon + "from repo#n · edit on github". No input.
	 */
	titleLocked?: JSX.Element;
	/** One-line muted note at the top of the header (e.g. a detached mirror's note). */
	note?: JSX.Element;
	fields?: readonly EditorField[];
	/** Status line, e.g. "last saved 2 min ago · by you". */
	status?: JSX.Element;
	/** Right side of the status line, e.g. a "view history →" link. */
	statusAside?: JSX.Element;
	/** Actions row; one `variant="primary"` at most. */
	actions?: JSX.Element;
	/** Error shown above the header (e.g. a Banner). */
	error?: JSX.Element;
	tabs?: readonly EditorTab[];
	defaultTab?: string;
	/** Free content below the header when there are no tabs. */
	children?: JSX.Element;
	class?: string;
	"data-testid"?: string;
};

export function EditorShell(props: EditorShellProps) {
	const first_tab = () => props.defaultTab ?? props.tabs?.[0]?.value ?? "";

	return (
		<div class={["editor-shell", props.class ?? ""].filter(Boolean).join(" ")} data-testid={props["data-testid"]}>
			<Show when={props.error}>{props.error}</Show>

			<div class="editor-shell-header">
				<Show when={props.note}>{props.note}</Show>
				<Show
					when={props.titleLocked}
					fallback={
						<input
							type="text"
							id={props.titleId}
							class="editor-shell-title"
							aria-label={props.titleLabel ?? "title"}
							placeholder={props.titlePlaceholder ?? "untitled"}
							value={props.title}
							data-testid={props.titleTestId}
							onInput={(e) => {
								props.onTitleInput(e.currentTarget.value);
							}}
						/>
					}
				>
					{(locked_note) => (
						<div class="editor-shell-title-row">
							<h2 class="editor-shell-title-locked" data-testid={props.titleTestId}>
								{props.title}
							</h2>
							<span class="editor-shell-title-lock">{locked_note()}</span>
						</div>
					)}
				</Show>

				<Show when={(props.fields?.length ?? 0) > 0}>
					<div class="editor-shell-meta">
						<For each={props.fields}>
							{(field) => (
								<div class={field.wide ? "editor-shell-field editor-shell-field--wide" : "editor-shell-field"}>
									<label class="editor-shell-label" for={field.id}>
										<span>{field.label}</span>
										<Show when={field.note}>
											<span class="editor-shell-field-note">{field.note}</span>
										</Show>
									</label>
									{field.control}
								</div>
							)}
						</For>
					</div>
				</Show>

				<Show when={props.status || props.statusAside}>
					<div class="editor-shell-status">
						<span>{props.status}</span>
						<Show when={props.statusAside}>
							<span>{props.statusAside}</span>
						</Show>
					</div>
				</Show>

				<Show when={props.actions}>
					<div class="editor-shell-actions">{props.actions}</div>
				</Show>
			</div>

			<Show when={props.tabs && props.tabs.length > 0} fallback={props.children}>
				<Tabs defaultValue={first_tab()}>
					<TabList>
						<For each={props.tabs}>{(tab) => <Tab value={tab.value}>{tab.label}</Tab>}</For>
					</TabList>
					<For each={props.tabs}>
						{(tab) => (
							<TabPanel value={tab.value}>
								<div class="editor-shell-panel">{tab.content}</div>
							</TabPanel>
						)}
					</For>
				</Tabs>
			</Show>
		</div>
	);
}
