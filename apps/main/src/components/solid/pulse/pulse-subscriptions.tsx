import IslandBoundary from "@/components/solid/pipelines/island-boundary";
import { err, ok, type Result } from "@devpad/api";
import { getBrowserClient } from "@devpad/core/ui/client";
import { SettingRow, use_optimistic } from "@devpad/core/ui";
import {
	Badge,
	Banner,
	Button,
	Empty,
	FormField,
	Input,
	Modal,
	ModalBody,
	ModalFooter,
	ModalHeader,
	ModalTitle,
	Select,
} from "@f0rbit/ui";
import Plus from "lucide-solid/icons/plus";
import Trash2 from "lucide-solid/icons/trash-2";
import { createSignal, For, Show } from "solid-js";
import { z } from "zod";
import { run_task } from "@/lib/run-task";
import type { PulseReadError as ReadError } from "./pulse-model";
import PulseReadError from "./pulse-read-error";

// The pulse proxy returns subscription rows as `unknown[]`; these are the fields this view reads.
const SubscriptionSchema = z.object({
	id: z.string(),
	name: z.string().nullish(),
	channel: z.object({ kind: z.string().optional(), webhook_url: z.string().optional() }).nullish(),
	filter: z.record(z.string(), z.unknown()).nullish(),
	cooldown_seconds: z.number().nullish(),
});
type Subscription = z.infer<typeof SubscriptionSchema>;

const parse_subscriptions = (rows: unknown[]): Subscription[] =>
	rows.flatMap((row) => {
		const parsed = SubscriptionSchema.safeParse(row);
		return parsed.success ? [parsed.data] : [];
	});

type PulseSubscriptionsProps = {
	projectId: string;
	subscriptions: unknown[];
	error?: ReadError | null;
};

const LEVELS = ["any", "fatal", "error", "warn", "info"] as const;

const min_level_of = (sub: Subscription): string => {
	const level = sub.filter?.min_level;
	return typeof level === "string" ? level : "any";
};

const filter_for = (level: string): Record<string, unknown> => (level === "any" ? {} : { min_level: level });

const field_value = (e: Event): string =>
	e.currentTarget instanceof HTMLInputElement || e.currentTarget instanceof HTMLSelectElement
		? e.currentTarget.value
		: "";

/** Writes a subscription's min level through the existing `subs.update`, as a Result for `use_optimistic`. */
const write_min_level = async (id: string, level: string): Promise<Result<string, string>> => {
	const result = await getBrowserClient().pulse.subs.update(id, { filter: filter_for(level) });
	return result.ok ? ok(level) : err(result.error.message);
};

export default function PulseSubscriptions(props: PulseSubscriptionsProps) {
	return (
		<IslandBoundary component="PulseSubscriptions">
			<PulseSubscriptionsContent {...props} />
		</IslandBoundary>
	);
}

function PulseSubscriptionsContent(props: PulseSubscriptionsProps) {
	const [subs, setSubs] = createSignal<Subscription[]>(parse_subscriptions(props.subscriptions));
	const [showCreate, setShowCreate] = createSignal(false);
	const [deleteTarget, setDeleteTarget] = createSignal<Subscription | null>(null);
	const [loading, setLoading] = createSignal(false);
	const [error, setError] = createSignal<string | null>(null);

	const [name, setName] = createSignal("");
	const [webhookUrl, setWebhookUrl] = createSignal("");
	const [minLevel, setMinLevel] = createSignal<string>("error");
	const [cooldown, setCooldown] = createSignal("60");

	const levels = use_optimistic<string, string, string>((id) => {
		const sub = subs().find((s) => s.id === id);
		return sub ? min_level_of(sub) : undefined;
	}, write_min_level);

	const resetForm = () => {
		setName("");
		setWebhookUrl("");
		setMinLevel("error");
		setCooldown("60");
		setError(null);
	};

	const closeCreate = () => {
		setShowCreate(false);
		resetForm();
	};

	const refresh = async () => {
		const result = await getBrowserClient().pulse.subs.list({ project_id: props.projectId });
		if (!result.ok) return;
		setSubs(parse_subscriptions(result.value));
		levels.sync();
	};

	const handleCreate = async () => {
		const url = webhookUrl().trim();
		if (!url) {
			setError("a webhook url is required");
			return;
		}
		setLoading(true);
		setError(null);
		const result = await getBrowserClient().pulse.subs.create({
			project_id: props.projectId,
			name: name().trim() || "discord-notifications",
			filter: filter_for(minLevel()),
			channel: { kind: "discord", webhook_url: url },
			cooldown_seconds: Number(cooldown()) || 60,
		});
		if (!result.ok) {
			setError(result.error.message);
			setLoading(false);
			return;
		}
		await refresh();
		closeCreate();
		setLoading(false);
	};

	const handleDelete = async () => {
		const target = deleteTarget();
		if (!target) return;
		setLoading(true);
		setError(null);
		const result = await getBrowserClient().pulse.subs.delete(target.id);
		if (!result.ok) {
			setError(result.error.message);
			setLoading(false);
			return;
		}
		setSubs((prev) => prev.filter((s) => s.id !== target.id));
		setDeleteTarget(null);
		setLoading(false);
	};

	return (
		<div class="stack">
			<div class="row row-between">
				<span class="pulse-card-title">alerts</span>
				<Button variant="primary" size="sm" onClick={() => setShowCreate(true)} data-testid="pulse-sub-create">
					<Plus size={16} /> new subscription
				</Button>
			</div>

			<Show when={props.error}>{(read_error) => <PulseReadError error={read_error()} />}</Show>

			<Show when={!showCreate() && !deleteTarget() ? error() : null}>
				{(message) => (
					<Banner tone="error" size="compact" onDismiss={() => setError(null)}>
						{message()}
					</Banner>
				)}
			</Show>

			<Show
				when={subs().length > 0}
				fallback={
					!props.error && (
						<Empty
							size="sm"
							title="no subscriptions"
							description="create a discord subscription to be notified about errors and events."
						/>
					)
				}
			>
				<div class="pulse-subs" data-testid="pulse-subs-list">
					<For each={subs()}>
						{(sub) => (
							<SettingRow
								data-testid={`pulse-sub-${sub.id}`}
								label={
									<span class="row row-sm">
										<span class="pulse-card-title">{sub.name ?? "(unnamed)"}</span>
										<Badge shape="square" size="sm">
											{sub.channel?.kind ?? "discord"}
										</Badge>
									</span>
								}
								description={
									<Show when={sub.channel?.webhook_url}>
										{(url) => <span class="pulse-mono pulse-truncate">{url()}</span>}
									</Show>
								}
								pending={levels.pending(sub.id)}
								error={
									<Show when={levels.error(sub.id)}>{(message) => <>couldn't save, reverted · {message()}</>}</Show>
								}
							>
								<div class="row row-sm">
									<Select
										aria-label={`minimum level for ${sub.name ?? "subscription"}`}
										value={levels.value(sub.id) ?? "any"}
										onChange={(e: Event) => {
											const next = field_value(e);
											run_task(
												levels.run(sub.id, () => next),
												{ component: "pulse-subscriptions", action: "min-level" },
											);
										}}
									>
										<For each={LEVELS}>
											{(lv) => (
												// `selected`, not just the select's `value`: SSR has no select value attribute, and
												// Solid sets `value` before the options exist, so the stored level never showed.
												<option value={lv} selected={lv === (levels.value(sub.id) ?? "any")}>
													{lv === "any" ? "any level" : `${lv}+`}
												</option>
											)}
										</For>
									</Select>
									<Button
										size="sm"
										variant="secondary"
										tone="error"
										icon
										label={`delete ${sub.name ?? "subscription"}`}
										onClick={() => setDeleteTarget(sub)}
										data-testid={`pulse-sub-delete-${sub.id}`}
									>
										<Trash2 size={14} />
									</Button>
								</div>
							</SettingRow>
						)}
					</For>
				</div>
			</Show>

			<Modal open={showCreate()} onClose={closeCreate}>
				<ModalHeader>
					<ModalTitle>new subscription</ModalTitle>
				</ModalHeader>
				<ModalBody>
					<div class="stack stack-sm">
						<Show when={error()}>
							{(message) => (
								<Banner tone="error" size="compact">
									{message()}
								</Banner>
							)}
						</Show>
						<FormField label="name" id="pulse-sub-name">
							<Input
								id="pulse-sub-name"
								value={name()}
								onInput={(e: Event) => setName(field_value(e))}
								placeholder="discord-notifications"
							/>
						</FormField>
						<FormField label="discord webhook url" id="pulse-sub-webhook-url" required>
							<Input
								id="pulse-sub-webhook-url"
								value={webhookUrl()}
								onInput={(e: Event) => setWebhookUrl(field_value(e))}
								placeholder="https://discord.com/api/webhooks/…"
								data-testid="pulse-sub-webhook"
							/>
						</FormField>
						<FormField label="minimum level" id="pulse-sub-level">
							<Select id="pulse-sub-level" value={minLevel()} onChange={(e: Event) => setMinLevel(field_value(e))}>
								<For each={LEVELS}>
									{(lv) => (
										<option value={lv} selected={lv === minLevel()}>
											{lv === "any" ? "any level" : `${lv}+`}
										</option>
									)}
								</For>
							</Select>
						</FormField>
						<FormField label="cooldown (seconds)" id="pulse-sub-cooldown">
							<Input
								id="pulse-sub-cooldown"
								type="number"
								value={cooldown()}
								onInput={(e: Event) => setCooldown(field_value(e))}
							/>
						</FormField>
					</div>
				</ModalBody>
				<ModalFooter>
					<Button variant="secondary" onClick={closeCreate} disabled={loading()}>
						cancel
					</Button>
					<Button
						variant="primary"
						onClick={() => {
							run_task(handleCreate(), { component: "pulse-subscriptions", action: "create" });
						}}
						loading={loading()}
						disabled={loading()}
						data-testid="pulse-sub-submit"
					>
						create
					</Button>
				</ModalFooter>
			</Modal>

			<Modal open={deleteTarget() !== null} onClose={() => setDeleteTarget(null)}>
				<ModalHeader>
					<ModalTitle>delete subscription</ModalTitle>
				</ModalHeader>
				<ModalBody>
					<div class="stack stack-sm">
						<Show when={error()}>
							{(message) => (
								<Banner tone="error" size="compact">
									{message()}
								</Banner>
							)}
						</Show>
						<p>
							delete <strong>{deleteTarget()?.name ?? "this subscription"}</strong>? notifications stop immediately.
						</p>
					</div>
				</ModalBody>
				<ModalFooter>
					<Button variant="secondary" onClick={() => setDeleteTarget(null)} disabled={loading()}>
						cancel
					</Button>
					<Button
						variant="primary"
						tone="error"
						onClick={() => {
							run_task(handleDelete(), { component: "pulse-subscriptions", action: "delete" });
						}}
						loading={loading()}
						disabled={loading()}
					>
						delete
					</Button>
				</ModalFooter>
			</Modal>
		</div>
	);
}
