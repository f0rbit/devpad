import IslandBoundary from "@/components/solid/pipelines/island-boundary";
import { getBrowserClient } from "@devpad/core/ui/client";
import type { ApiKey } from "@devpad/schema";
import { Banner, Button, Fieldset, FormField, Input, ListRow } from "@f0rbit/ui";
import { createSignal, For, onMount, Show } from "solid-js";
import { run_task } from "@/lib/run-task";

export type ScopedKeysProps = { projectId: string };

/**
 * Task B3.4 — per-project API key issuance. `GET /keys` has no project
 * filter of its own (returns the caller's full key list, project-scoped or
 * not), so this panel filters client-side to `project_id === props.projectId`.
 *
 * `revealedKey` is intentionally a SEPARATE signal from the key list — it
 * holds the raw key returned exactly once by `create()` and is cleared the
 * moment the user dismisses it (never re-derivable from the list, which
 * only ever carries the hash).
 */
export default function ScopedKeys(props: ScopedKeysProps) {
	return (
		<IslandBoundary component="ScopedKeys">
			<ScopedKeysContent {...props} />
		</IslandBoundary>
	);
}

function ScopedKeysContent(props: ScopedKeysProps) {
	const client = getBrowserClient();
	const [keys, setKeys] = createSignal<ApiKey[]>([]);
	const [name, setName] = createSignal("");
	const [revealedKey, setRevealedKey] = createSignal<string | null>(null);
	const [creating, setCreating] = createSignal(false);
	const [error, setError] = createSignal<string | null>(null);
	const [confirmingRevoke, setConfirmingRevoke] = createSignal<string | null>(null);

	async function load(): Promise<void> {
		const result = await client.auth.keys.list();
		if (result.ok) setKeys(result.value.filter((k) => k.project_id === props.projectId));
	}
	onMount(() => {
		run_task(load(), { component: "scoped-keys", action: "load" });
	});

	async function create(): Promise<void> {
		const trimmed = name().trim();
		setCreating(true);
		setError(null);
		const result = await client.auth.keys.create({ name: trimmed || undefined, project_id: props.projectId });
		setCreating(false);
		if (!result.ok) {
			setError(result.error.message);
			return;
		}
		setRevealedKey(result.value.key.raw_key);
		setName("");
		await load();
	}

	/** Craft fast-follow #13d (taste/IA critic) — revoking is destructive and irreversible (the key stops working immediately), so a bare one-click link isn't enough; a second inline "confirm?" click is the smallest step that still catches a stray click. */
	async function revoke(id: string): Promise<void> {
		setError(null);
		const result = await client.auth.keys.revoke(id);
		setConfirmingRevoke(null);
		if (!result.ok) {
			setError(`Couldn't revoke the key: ${result.error.message}`);
			return;
		}
		await load();
	}

	return (
		<Fieldset legend="project-scoped api keys" count={keys().length} data-testid="scoped-keys" class="scoped-keys">
			<div class="stack">
				<Show when={revealedKey()}>
					{(key) => {
						const done = (
							<Button
								variant="primary"
								size="sm"
								data-testid="scoped-key-reveal-done"
								onClick={() => {
									setRevealedKey(null);
								}}
							>
								done
							</Button>
						);
						return (
							<Banner
								tone="warning"
								title="copy this key now; it's shown once"
								actions={done}
								data-testid="scoped-key-reveal"
							>
								<code class="scoped-key-raw" data-testid="scoped-key-raw">
									{key()}
								</code>
							</Banner>
						);
					}}
				</Show>

				<div class="scoped-key-create">
					<FormField
						label="new key"
						id="scoped-key-name"
						class="scoped-key-name"
						description="works only on this project's API routes"
					>
						<Input
							id="scoped-key-name"
							placeholder="key name (optional)"
							value={name()}
							onInput={(e) => {
								setName(e.currentTarget.value);
							}}
						/>
					</FormField>
					<Button
						variant="secondary"
						data-testid="scoped-key-create"
						loading={creating()}
						onClick={() => {
							run_task(create(), { component: "scoped-keys", action: "create" });
						}}
					>
						create key
					</Button>
				</div>

				<Show when={error()}>
					<Banner tone="error" size="compact">
						{error()}
					</Banner>
				</Show>

				<Show when={keys().length > 0} fallback={<p class="text-sm text-faint">No project-scoped keys yet.</p>}>
					<div class="stack stack-sm" data-testid="scoped-key-list">
						<For each={keys()}>
							{(key) => {
								const subtitle = key.enabled ? "enabled" : "disabled";
								const trailing = (
									<Show
										when={confirmingRevoke() === key.id}
										fallback={
											<Button
												variant="ghost"
												tone="error"
												size="sm"
												data-testid="scoped-key-revoke"
												onClick={() => {
													setConfirmingRevoke(key.id);
												}}
											>
												revoke
											</Button>
										}
									>
										<span class="row row-sm">
											<Button
												variant="secondary"
												tone="error"
												size="sm"
												data-testid="scoped-key-revoke-confirm"
												onClick={() => {
													run_task(revoke(key.id), { component: "scoped-keys", action: "revoke" });
												}}
											>
												revoke for good
											</Button>
											<Button
												variant="ghost"
												size="sm"
												onClick={() => {
													setConfirmingRevoke(null);
												}}
											>
												cancel
											</Button>
										</span>
									</Show>
								);
								return (
									<ListRow
										title={key.name ?? "unnamed key"}
										subtitle={subtitle}
										trailing={trailing}
										data-testid="scoped-key-item"
										data-key-id={key.id}
									/>
								);
							}}
						</For>
					</div>
				</Show>
			</div>
		</Fieldset>
	);
}
