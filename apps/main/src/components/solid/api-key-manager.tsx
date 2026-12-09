import IslandBoundary from "@/components/solid/pipelines/island-boundary";
import { getBrowserClient } from "@devpad/core/ui/client";
import type { ApiKey } from "@devpad/schema";
import {
	Badge,
	Banner,
	Button,
	CodeBlock,
	FormField,
	Input,
	ListRow,
	Modal,
	ModalBody,
	ModalFooter,
	ModalHeader,
	ModalTitle,
	Section,
	Select,
} from "@f0rbit/ui";
import Key from "lucide-solid/icons/key";
import Plus from "lucide-solid/icons/plus";
import Trash2 from "lucide-solid/icons/trash-2";
import { createSignal, For, Show } from "solid-js";
import { run_task } from "@/lib/run-task";
import { track } from "@/lib/pulse";

type ApiKeyManagerProps = {
	keys: ApiKey[];
};

const formatDate = (dateString?: string | null) => {
	if (!dateString) return null;
	return new Date(dateString).toLocaleDateString("en-US", {
		month: "short",
		day: "numeric",
		year: "numeric",
	});
};

type ApiKeyScope = "devpad" | "blog" | "media" | "pulse" | "all";

const SCOPE_OPTIONS: { value: ApiKeyScope; label: string }[] = [
	{ value: "all", label: "all: full access (default)" },
	{ value: "devpad", label: "devpad: projects, tasks, milestones, goals" },
	{ value: "pulse", label: "pulse: analytics proxy + admin" },
	{ value: "blog", label: "blog: blog content + drafts" },
	{ value: "media", label: "media: timeline + platform connections" },
];

export default function ApiKeyManager(props: ApiKeyManagerProps) {
	return (
		<IslandBoundary component="ApiKeyManager">
			<ApiKeyManagerContent {...props} />
		</IslandBoundary>
	);
}

function ApiKeyManagerContent(props: ApiKeyManagerProps) {
	const [keys, setKeys] = createSignal<ApiKey[]>(props.keys);
	const [showCreate, setShowCreate] = createSignal(false);
	const [newKeyName, setNewKeyName] = createSignal("");
	const [newKeyScope, setNewKeyScope] = createSignal<ApiKeyScope>("all");
	const [createdKey, setCreatedKey] = createSignal<string | null>(null);
	const [deleteTarget, setDeleteTarget] = createSignal<ApiKey | null>(null);
	const [loading, setLoading] = createSignal(false);
	const [error, setError] = createSignal<string | null>(null);

	const handleCreate = async () => {
		setLoading(true);
		setError(null);
		const apiClient = getBrowserClient();
		const result = await apiClient.auth.keys.create({
			name: newKeyName() || undefined,
			scope: newKeyScope(),
		});
		if (!result.ok) {
			setError(result.error.message);
			setLoading(false);
			return;
		}
		setCreatedKey(result.value.key.raw_key);
		track("api_key_created", { scope: newKeyScope() });
		const listResult = await apiClient.auth.keys.list();
		if (listResult.ok) {
			setKeys(listResult.value);
		}
		setNewKeyName("");
		setNewKeyScope("all");
		setLoading(false);
	};

	const handleDelete = async () => {
		const target = deleteTarget();
		if (!target) return;
		setLoading(true);
		setError(null);
		const apiClient = getBrowserClient();
		const result = await apiClient.auth.keys.revoke(target.id);
		if (result.ok) {
			setKeys((prev) => prev.filter((k) => k.id !== target.id));
			setDeleteTarget(null);
			track("api_key_revoked");
		} else {
			setError(result.error.message);
		}
		setLoading(false);
	};

	const handleCloseCreated = () => {
		setCreatedKey(null);
		setShowCreate(false);
	};

	const close_create = () => {
		setShowCreate(false);
		setNewKeyName("");
		setError(null);
	};

	const create_button = (
		<Button variant="secondary" size="sm" onClick={() => setShowCreate(true)}>
			<Plus size={16} /> create key
		</Button>
	);

	const section_title = <span class="page-section-title">api keys</span>;

	return (
		<Section
			title={section_title}
			level={2}
			description="Keys authenticate the CLI, the MCP server and your own scripts."
			actions={create_button}
			data-testid="api-key-manager"
		>
			<div class="stack stack-sm">
				<Show when={error()}>
					<Banner tone="error" size="compact">
						{error()}
					</Banner>
				</Show>

				<Show when={keys().length > 0} fallback={<p class="text-sm text-faint">no keys yet</p>}>
					<For each={keys()}>
						{(key) => {
							const leading = <Key size={16} class="text-faint" />;
							const title = (
								<span class="row row-sm">
									<span class={key.name ? undefined : "text-faint"}>{key.name || "unnamed key"}</span>
									<Badge variant="info">{key.scope}</Badge>
								</span>
							);
							const subtitle = (
								<span>
									created {formatDate(key.created_at)}
									{key.last_used_at ? ` · used ${formatDate(key.last_used_at) ?? ""}` : ""}
								</span>
							);
							const trailing = (
								<Button
									variant="ghost"
									tone="error"
									size="sm"
									icon
									label={`delete ${key.name || "key"}`}
									onClick={() => setDeleteTarget(key)}
								>
									<Trash2 size={16} />
								</Button>
							);
							return <ListRow leading={leading} title={title} subtitle={subtitle} trailing={trailing} />;
						}}
					</For>
				</Show>
			</div>

			<Modal open={showCreate() && !createdKey()} onClose={close_create}>
				<ModalHeader>
					<ModalTitle>create api key</ModalTitle>
				</ModalHeader>
				<ModalBody>
					<div class="stack stack-sm">
						<FormField label="name" id="api-key-name" description="optional; helps you tell keys apart">
							<Input
								id="api-key-name"
								placeholder="e.g. CI pipeline, local dev"
								value={newKeyName()}
								onInput={(e) => setNewKeyName(e.currentTarget.value)}
							/>
						</FormField>
						<FormField label="scope" id="api-key-scope" description="what this key can do">
							<Select
								id="api-key-scope"
								value={newKeyScope()}
								onChange={(e) => setNewKeyScope(e.currentTarget.value as ApiKeyScope)}
							>
								<For each={SCOPE_OPTIONS}>
									{(opt) => (
										<option value={opt.value} selected={opt.value === newKeyScope()}>
											{opt.label}
										</option>
									)}
								</For>
							</Select>
						</FormField>
					</div>
				</ModalBody>
				<ModalFooter>
					<Button variant="ghost" onClick={close_create}>
						cancel
					</Button>
					<Button
						variant="primary"
						loading={loading()}
						onClick={() => {
							run_task(handleCreate(), { component: "api-key-manager", action: "create" });
						}}
					>
						create
					</Button>
				</ModalFooter>
			</Modal>

			<Modal open={!!createdKey()} onClose={handleCloseCreated}>
				<ModalHeader>
					<ModalTitle>key created</ModalTitle>
				</ModalHeader>
				<ModalBody>
					<div class="stack stack-sm">
						<Banner tone="warning" size="compact">
							Copy this key now. It won't be shown again.
						</Banner>
						<CodeBlock code={createdKey() ?? ""} />
					</div>
				</ModalBody>
				<ModalFooter>
					<Button variant="primary" onClick={handleCloseCreated}>
						done
					</Button>
				</ModalFooter>
			</Modal>

			<Modal open={!!deleteTarget()} onClose={() => setDeleteTarget(null)}>
				<ModalHeader>
					<ModalTitle>delete api key</ModalTitle>
				</ModalHeader>
				<ModalBody>
					<p class="text-sm">
						delete <strong>{deleteTarget()?.name || "this key"}</strong>? Anything using it loses access straight away.
					</p>
				</ModalBody>
				<ModalFooter>
					<Button variant="ghost" onClick={() => setDeleteTarget(null)}>
						cancel
					</Button>
					<Button
						variant="primary"
						tone="error"
						loading={loading()}
						onClick={() => {
							run_task(handleDelete(), { component: "api-key-manager", action: "delete" });
						}}
					>
						delete
					</Button>
				</ModalFooter>
			</Modal>
		</Section>
	);
}
