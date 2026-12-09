import type { ConfigSchemaType, TagWithTypedColor } from "@devpad/schema";
import { Banner, Button, ChipInput, Fieldset, FormField, Input, Select } from "@f0rbit/ui";
import Plus from "lucide-solid/icons/plus";
import X from "lucide-solid/icons/x";
import { createSignal, For, Index, Show } from "solid-js";
import { createStore } from "solid-js/store";

/** Boilerplate match patterns for the common scanner tags. */
const DEFAULT_CONFIGS = {
	todo: ["@todo", "// TODO:"],
	bug: ["@bug", "// BUG:"],
	fix: ["@fix", "// FIX:"],
	idea: ["@idea", "// IDEA:"],
};

type DefaultConfig = keyof typeof DEFAULT_CONFIGS;

const DEFAULT_NAMES = Object.keys(DEFAULT_CONFIGS) as DefaultConfig[];

type Config = ConfigSchemaType;

export type Branch = { name: string; commit: { message?: string } };

export type ScanningProps = {
	config: Config;
	branches: Branch[] | null;
	scan_branch: string | undefined | null;
	user_tags: TagWithTypedColor[];
};

type ScanTag = Config["tags"][number];

/** First rule a tag list breaks: names unique, match patterns unique across tags. */
export const scan_tags_error = (tags: readonly ScanTag[]): string | null => {
	const names = new Set<string>();
	const matches = new Set<string>();
	for (const tag of tags) {
		if (!tag.name) continue;
		if (names.has(tag.name)) return `tag "${tag.name}" appears twice; tag names must be unique`;
		names.add(tag.name);
		for (const match of tag.match) {
			if (!match) continue;
			if (matches.has(match)) return `"${match}" is used by two tags; each pattern can belong to one tag`;
			matches.add(match);
		}
	}
	return null;
};

/** Editable scanner config: the store, its validation and whether it differs from what was loaded. */
export function create_scanning(props: ScanningProps) {
	const [config, setConfig] = createStore({
		tags: props.config.tags,
		ignore: props.config.ignore,
		branch: props.scan_branch ?? props.branches?.[0]?.name ?? null,
	});
	const snapshot = () => JSON.stringify({ tags: config.tags, ignore: config.ignore, branch: config.branch });
	const initial = snapshot();

	return {
		config,
		setConfig,
		error: () => scan_tags_error(config.tags),
		dirty: () => snapshot() !== initial,
		request: () => ({
			config: {
				tags: config.tags.filter((tag) => tag.name && tag.match.length > 0),
				ignore: config.ignore.filter((path) => path.trim()),
			},
			scan_branch: config.branch ?? undefined,
		}),
	};
}

export type Scanning = ReturnType<typeof create_scanning>;

export function ScanningFieldset(props: {
	scanning: Scanning;
	branches: Branch[] | null;
	user_tags: TagWithTypedColor[];
	/** Repository scan action, shown when the project has a repo. */
	scan?: { run: () => void; busy: boolean; message: string | null; failed: boolean };
}) {
	const { config, setConfig } = props.scanning;
	const [presets_open, setPresetsOpen] = createSignal(config.tags.length === 0);

	const remaining_presets = () => DEFAULT_NAMES.filter((name) => !config.tags.some((tag) => tag.name === name));

	const commit_message = () => props.branches?.find((b) => b.name === config.branch)?.commit.message;

	const add_preset = (name: DefaultConfig) => {
		setConfig("tags", (prev) => [...prev, { name, match: [...DEFAULT_CONFIGS[name]] }]);
	};

	return (
		<Fieldset legend="scanning" description="todo comments → tasks">
			<div class="stack">
				<Show when={props.branches}>
					{(branches) => (
						<FormField label="branch" id="scan-branch" description={commit_message()}>
							<Select
								id="scan-branch"
								value={config.branch ?? ""}
								onChange={(e) => {
									setConfig("branch", e.currentTarget.value);
								}}
							>
								<For each={branches()}>
									{(branch) => (
										<option value={branch.name} selected={branch.name === config.branch}>
											{branch.name}
										</option>
									)}
								</For>
							</Select>
						</FormField>
					)}
				</Show>

				<datalist id="scan-tag-options">
					<For each={props.user_tags}>{(tag) => <option value={tag.title}>{tag.title}</option>}</For>
				</datalist>

				<FormField label="match tags" description="each tag turns comments matching its patterns into tasks">
					<div class="stack stack-sm">
						<Index each={config.tags}>
							{(tag, index) => (
								<div class="scan-tag-row" data-testid="scan-tag-row">
									<Input
										aria-label="tag name"
										placeholder="tag name"
										list="scan-tag-options"
										value={tag().name}
										onInput={(e) => {
											setConfig("tags", index, "name", e.currentTarget.value);
										}}
									/>
									<ChipInput
										aria-label={`patterns for ${tag().name || "this tag"}`}
										value={tag().match}
										onChange={(match) => {
											setConfig("tags", index, "match", match);
										}}
										placeholder="add a pattern, e.g. // TODO:"
									/>
									<Button
										variant="ghost"
										size="sm"
										icon
										label={`remove ${tag().name || "tag"}`}
										onClick={() => {
											setConfig("tags", (prev) => prev.filter((_, i) => i !== index));
										}}
									>
										<X size={16} />
									</Button>
								</div>
							)}
						</Index>
						<div class="cluster">
							<Button
								variant="secondary"
								size="sm"
								onClick={() => {
									setConfig("tags", (prev) => [...prev, { name: "", match: [] }]);
								}}
							>
								<Plus size={16} /> add tag
							</Button>
							<Show when={remaining_presets().length > 0}>
								<Show
									when={presets_open()}
									fallback={
										<Button variant="ghost" size="sm" onClick={() => setPresetsOpen(true)}>
											presets…
										</Button>
									}
								>
									<For each={remaining_presets()}>
										{(name) => (
											<Button
												variant="ghost"
												size="sm"
												title={`add the boilerplate patterns for ${name}`}
												onClick={() => {
													add_preset(name);
												}}
											>
												+ {name}
											</Button>
										)}
									</For>
								</Show>
							</Show>
						</div>
					</div>
				</FormField>

				<Show when={props.scanning.error()}>
					{(message) => (
						<Banner tone="error" size="compact">
							{message()}
						</Banner>
					)}
				</Show>

				<FormField label="ignore paths" id="scan-ignore" description="globs the scanner skips, e.g. node_modules/**">
					<ChipInput
						id="scan-ignore"
						value={config.ignore}
						onChange={(ignore) => {
							setConfig("ignore", ignore);
						}}
						placeholder="add a path…"
					/>
				</FormField>

				<Show when={props.scan}>
					{(scan) => (
						<>
							<Show when={scan().message}>
								{(message) => (
									<Banner tone={scan().failed ? "error" : "info"} size="compact">
										{message()}
									</Banner>
								)}
							</Show>
							<div class="row row-end">
								<Button variant="secondary" id="scan-repo" loading={scan().busy} onClick={scan().run}>
									scan repository
								</Button>
							</div>
						</>
					)}
				</Show>
			</div>
		</Fieldset>
	);
}
