import { Button } from "@f0rbit/ui";
import Pause from "lucide-solid/icons/pause";
import Play from "lucide-solid/icons/play";
import RefreshCw from "lucide-solid/icons/refresh-cw";
import Trash2 from "lucide-solid/icons/trash-2";
import { createSignal, Show } from "solid-js";
import { ErrorDisplay } from "@devpad/core/ui";
import { run_task } from "@/lib/run-task";
import { getClient } from "@/utils/client";

type Props = {
	accountId: string;
	isActive: boolean;
	state: "active" | "inactive";
	onAction: () => void;
};

export default function ConnectionActions(props: Props) {
	const [refreshing, setRefreshing] = createSignal(false);
	const [toggling, setToggling] = createSignal(false);
	const [deleting, setDeleting] = createSignal(false);
	const [error, setError] = createSignal<string | null>(null);

	const handleRefresh = async () => {
		setRefreshing(true);
		setError(null);
		const result = await getClient().media.connections.refresh(props.accountId);
		setRefreshing(false);
		if (!result.ok) {
			setError(result.error.message);
			return;
		}
		props.onAction();
	};

	const handleToggle = async () => {
		setToggling(true);
		setError(null);
		const result = await getClient().media.connections.updateStatus(props.accountId, !props.isActive);
		setToggling(false);
		if (!result.ok) {
			setError(result.error.message);
			return;
		}
		props.onAction();
	};

	const handleDelete = async () => {
		if (!confirm("Remove this connection? This cannot be undone.")) return;
		setDeleting(true);
		setError(null);
		const result = await getClient().media.connections.delete(props.accountId);
		setDeleting(false);
		if (!result.ok) {
			setError(result.error.message);
			return;
		}
		props.onAction();
	};

	return (
		<>
			<div class="row row-sm">
				<Show when={props.state === "active"}>
					<Button
						icon
						variant="ghost"
						label="refresh data"
						onClick={() => {
							run_task(handleRefresh(), { component: "connection-actions", action: "refresh" });
						}}
						disabled={refreshing()}
					>
						<RefreshCw size={16} class={refreshing() ? "animate-spin" : ""} />
					</Button>
					<Button
						icon
						variant="ghost"
						label="pause syncing"
						onClick={() => {
							run_task(handleToggle(), { component: "connection-actions", action: "toggle" });
						}}
						disabled={toggling()}
					>
						<Pause size={16} />
					</Button>
				</Show>
				<Show when={props.state === "inactive"}>
					<Button
						icon
						variant="ghost"
						label="resume syncing"
						onClick={() => {
							run_task(handleToggle(), { component: "connection-actions", action: "toggle" });
						}}
						disabled={toggling()}
					>
						<Play size={16} />
					</Button>
				</Show>
				<Button
					icon
					variant="ghost"
					label="remove connection"
					onClick={() => {
						run_task(handleDelete(), { component: "connection-actions", action: "delete" });
					}}
					disabled={deleting()}
				>
					<Trash2 size={16} />
				</Button>
			</div>
			<Show when={error()}>{(message) => <ErrorDisplay class="text-xs" message={message()} />}</Show>
		</>
	);
}
