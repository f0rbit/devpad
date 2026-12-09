import IslandBoundary from "@/components/solid/pipelines/island-boundary";
import { getBrowserClient } from "@devpad/core/ui/client";
import type { PublicHook } from "@devpad/api";
import type { HookDelivery, HookDeliveryStatus } from "@devpad/schema";
import { SettingRow, StatusBadge } from "@devpad/core/ui";
import { Banner, Button, Fieldset, FormField, Select } from "@f0rbit/ui";
import { createSignal, For, onMount, Show } from "solid-js";
import { run_task } from "@/lib/run-task";

export type HookDeliveriesProps = { projectId: string };

const STATUS_LABEL: Record<HookDeliveryStatus | "all", string> = {
	failed_permanent: "failed",
	all: "all",
	pending: "pending",
	delivered: "delivered",
	failed_transient: "retrying",
};

const STATUS_OPTIONS: (HookDeliveryStatus | "all")[] = [
	"failed_permanent",
	"all",
	"pending",
	"delivered",
	"failed_transient",
];

/**
 * Task B3.4 — read-only delivery ledger + enable/disable toggle. Full hook
 * CRUD (trigger/action editing) stays out of scope (CLI/API is the editor);
 * this panel never calls `hooks.upsert`. Defaults the status filter to
 * `failed_permanent` — the visible DLQ, per the plan's "surfaced
 * prominently" — rather than a generic "all" default.
 */
export default function HookDeliveries(props: HookDeliveriesProps) {
	return (
		<IslandBoundary component="HookDeliveries">
			<HookDeliveriesContent {...props} />
		</IslandBoundary>
	);
}

function HookDeliveriesContent(props: HookDeliveriesProps) {
	const client = getBrowserClient();
	const [hooks, setHooks] = createSignal<PublicHook[]>([]);
	const [deliveriesByHook, setDeliveriesByHook] = createSignal<Record<string, HookDelivery[]>>({});
	const [statusFilter, setStatusFilter] = createSignal<HookDeliveryStatus | "all">("failed_permanent");
	const [toggleError, setToggleError] = createSignal<string | null>(null);

	async function loadDeliveries(hookList: PublicHook[], status: HookDeliveryStatus | "all"): Promise<void> {
		const entries = await Promise.all(
			hookList.map(async (hook) => {
				const result = await client.hooks.deliveries(hook.id, status === "all" ? undefined : status);
				return [hook.id, result.ok ? result.value : []] as const;
			}),
		);
		setDeliveriesByHook(Object.fromEntries(entries));
	}

	async function load(): Promise<void> {
		const result = await client.hooks.list(props.projectId);
		if (!result.ok) return;
		setHooks(result.value);
		await loadDeliveries(result.value, statusFilter());
	}
	onMount(() => {
		run_task(load(), { component: "hook-deliveries", action: "load" });
	});

	async function changeFilter(status: HookDeliveryStatus | "all"): Promise<void> {
		setStatusFilter(status);
		await loadDeliveries(hooks(), status);
	}

	async function toggle(hook: PublicHook): Promise<void> {
		setToggleError(null);
		const result = await client.hooks.setEnabled(hook.id, !hook.enabled);
		if (!result.ok) {
			setToggleError(
				`couldn't ${hook.enabled ? "disable" : "enable"} "${hook.trigger.kinds.join(", ")}": ${result.error.message}`,
			);
			return;
		}
		setHooks((prev) => prev.map((h) => (h.id === hook.id ? result.value : h)));
	}

	return (
		<Fieldset legend="hooks" count={hooks().length} class="hook-deliveries" data-testid="hook-deliveries">
			<div class="stack">
				<FormField label="show deliveries" id="hook-delivery-status-filter" class="hook-delivery-filter">
					<Select
						id="hook-delivery-status-filter"
						data-testid="hook-delivery-status-filter"
						value={statusFilter()}
						onChange={(e) => {
							run_task(changeFilter(e.currentTarget.value as HookDeliveryStatus | "all"), {
								component: "hook-deliveries",
								action: "filter",
							});
						}}
					>
						<For each={STATUS_OPTIONS}>
							{(status) => (
								<option value={status} selected={status === statusFilter()}>
									{STATUS_LABEL[status]}
								</option>
							)}
						</For>
					</Select>
				</FormField>

				<Show when={hooks().length === 0}>
					<p class="text-sm text-faint">No hooks on this project yet. Hooks are created with the CLI or the API.</p>
				</Show>
				<Show when={toggleError()}>
					<Banner tone="error" size="compact" data-testid="hook-toggle-error">
						{toggleError()}
					</Banner>
				</Show>

				<For each={hooks()}>
					{(hook) => {
						return (
							<div class="hook-delivery-group" data-testid="hook-group" data-hook-id={hook.id}>
								<SettingRow
									label={<span class="text-sm">{hook.trigger.kinds.join(", ")}</span>}
									description={hook.enabled ? "enabled · deliveries are sent" : "disabled · nothing is sent"}
								>
									<Button
										variant="secondary"
										size="sm"
										data-testid="hook-toggle-enabled"
										onClick={() => {
											run_task(toggle(hook), { component: "hook-deliveries", action: "toggle" });
										}}
									>
										{hook.enabled ? "disable" : "enable"}
									</Button>
								</SettingRow>
								<ul class="hook-delivery-list">
									<For each={deliveriesByHook()[hook.id] ?? []}>
										{(delivery) => (
											<li class="hook-delivery-item" data-testid="hook-delivery-item" data-status={delivery.status}>
												<div class="row row-sm">
													<StatusBadge kind="hook_delivery" value={delivery.status} />
													<span class="text-xs text-faint">{delivery.event_id}</span>
												</div>
												<Show when={delivery.last_error}>
													{(message) => (
														<Banner tone="error" size="compact">
															{message()}
														</Banner>
													)}
												</Show>
											</li>
										)}
									</For>
									<Show when={(deliveriesByHook()[hook.id] ?? []).length === 0}>
										<li class="text-sm text-faint">No deliveries match this filter.</li>
									</Show>
								</ul>
							</div>
						);
					}}
				</For>
			</div>
		</Fieldset>
	);
}
