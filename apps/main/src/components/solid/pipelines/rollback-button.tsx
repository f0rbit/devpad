import { getBrowserClient } from "@devpad/core/ui/client";
import {
	Banner,
	Button,
	Dropdown,
	DropdownItem,
	DropdownMenu,
	DropdownTrigger,
	Modal,
	ModalBody,
	ModalFooter,
	ModalHeader,
	ModalTitle,
} from "@f0rbit/ui";
import { createSignal, Show } from "solid-js";
import { run_task } from "@/lib/run-task";
import IslandBoundary from "@/components/solid/pipelines/island-boundary";

type RollbackButtonProps = {
	run_id: string;
	/** Set on external (#155) packages: rollback re-dispatches the previous successful commit's production deploy via CI. */
	external?: { repo: string; workflow: string } | null;
	/** The stage being rolled back (external: production; orchestrated: the current stage). Unknown → a generic title. */
	stage?: string | null;
};

/**
 * The run header's overflow menu. Its only entry is "roll back"; the page
 * mounts it only where `ROLLBACK_ELIGIBLE[run.status]` is true.
 */
export default function RollbackButton(props: RollbackButtonProps) {
	return (
		<IslandBoundary component="RollbackButton" run_id={props.run_id}>
			<RollbackButtonContent {...props} />
		</IslandBoundary>
	);
}

const RollbackButtonContent = (props: RollbackButtonProps) => {
	const [loading, setLoading] = createSignal(false);
	const [error, setError] = createSignal<string | null>(null);
	const [show_confirmation, setShowConfirmation] = createSignal(false);

	const close_confirmation = () => {
		if (loading()) return;
		setShowConfirmation(false);
	};

	const handle_rollback = async () => {
		setLoading(true);
		setError(null);

		const client = getBrowserClient();
		const result = await client.pipelines.rollback(props.run_id);

		if (!result.ok) {
			setError(result.error.message);
			setLoading(false);
			return;
		}

		window.location.reload();
	};

	return (
		<div data-testid="run-overflow">
			<Dropdown>
				<DropdownTrigger>
					<Button variant="ghost" size="sm" aria-haspopup="menu" data-testid="run-overflow-trigger">
						more ▾
					</Button>
				</DropdownTrigger>
				<DropdownMenu>
					<DropdownItem
						onClick={() => {
							setShowConfirmation(true);
						}}
						data-testid="run-rollback"
					>
						roll back
					</DropdownItem>
				</DropdownMenu>
			</Dropdown>
			<Modal open={show_confirmation()} onClose={close_confirmation}>
				<ModalHeader>
					<ModalTitle>{props.stage ? `roll back ${props.stage}?` : "roll back this run?"}</ModalTitle>
				</ModalHeader>
				<ModalBody>
					<Show
						when={props.external}
						fallback={<p class="text-sm">Rolling back reverts to the previous version. An in-flight run is aborted.</p>}
					>
						{(ext) => (
							<div class="stack stack-sm">
								<p class="text-sm">
									Rollback re-dispatches the production deploy of the previous successful commit's SHA via{" "}
									<code class="font-mono">{ext().repo}</code>'s GitHub workflow (
									<code class="font-mono">{ext().workflow}</code>).
								</p>
								<Banner
									tone="warning"
									size="compact"
									title="D1 migrations are not reversed"
									data-testid="rollback-migrations-note"
								>
									Rollback does not reverse D1/database migrations; schema changes from this run stay applied.
								</Banner>
							</div>
						)}
					</Show>
					<Show when={error()}>
						<Banner tone="error" size="compact">
							{error()}
						</Banner>
					</Show>
				</ModalBody>
				<ModalFooter>
					<Button
						variant="ghost"
						onClick={() => {
							close_confirmation();
						}}
						disabled={loading()}
					>
						cancel
					</Button>
					<Button
						variant="primary"
						tone="error"
						onClick={() => {
							run_task(handle_rollback(), { component: "rollback-button", action: "rollback" });
						}}
						loading={loading()}
					>
						roll back
					</Button>
				</ModalFooter>
			</Modal>
		</div>
	);
};
