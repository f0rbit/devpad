import IslandBoundary from "@/components/solid/pipelines/island-boundary";
import { getBrowserClient } from "@devpad/core/ui/client";
import { Banner, Button, CodeBlock, Empty, Modal, ModalBody, ModalFooter, ModalHeader, ModalTitle } from "@f0rbit/ui";
import Plus from "lucide-solid/icons/plus";
import { createSignal, Show } from "solid-js";
import { track } from "@/lib/pulse";
import { run_task } from "@/lib/run-task";

type PulseCreateIngestKeyProps = {
	projectId: string;
	/** Public ingest endpoint shown in the SDK snippet. */
	ingestUrl: string;
	/** An existing ingest key's id, when the project already has one. */
	existingKeyId?: string | null;
};

const sdk_snippet = (
	project_id: string,
	ingest_url: string,
): string => `import { createPulse } from "@f0rbit/pulse-client";

const pulse = createPulse({
  project_id: "${project_id}",
  ingest_key: "<your-ingest-key>",
  endpoint: "${ingest_url}",
});

pulse.event("signup", { plan: "pro" });`;

/** The "no data yet" setup panel: SDK snippet, ingest-key note, and key creation. */
export default function PulseCreateIngestKey(props: PulseCreateIngestKeyProps) {
	return (
		<IslandBoundary component="PulseCreateIngestKey">
			<PulseCreateIngestKeyContent {...props} />
		</IslandBoundary>
	);
}

function PulseCreateIngestKeyContent(props: PulseCreateIngestKeyProps) {
	const [loading, setLoading] = createSignal(false);
	const [createdKey, setCreatedKey] = createSignal<string | null>(null);
	const [error, setError] = createSignal<string | null>(null);

	const handleCreate = async () => {
		setLoading(true);
		setError(null);
		const result = await getBrowserClient().pulse.keys.create({
			project_id: props.projectId,
			name: "default",
		});
		if (!result.ok) {
			setError(result.error.message);
			setLoading(false);
			return;
		}
		setCreatedKey(result.value.plaintext);
		track("pulse_ingest_key_created", { project_id: props.projectId });
		setLoading(false);
	};

	return (
		<div class="stack">
			<Empty size="sm" title="no analytics data yet" description="add the pulse SDK to start collecting events." />
			<CodeBlock language="ts" code={sdk_snippet(props.projectId, props.ingestUrl)} />

			<Show when={props.existingKeyId}>
				{(key_id) => (
					<p class="text-sm text-faint">
						this project already has an ingest key (<code>{key_id()}</code>). create another one if you've lost it.
					</p>
				)}
			</Show>

			<div class="row">
				<Button
					variant="primary"
					onClick={() => {
						run_task(handleCreate(), { component: "pulse-create-ingest-key", action: "create" });
					}}
					loading={loading()}
					disabled={loading()}
					data-testid="pulse-create-key"
				>
					<Plus size={16} /> create ingest key
				</Button>
			</div>

			<Show when={error()}>
				{(message) => (
					<Banner tone="error" size="compact" title="couldn't create a key">
						{message()}
					</Banner>
				)}
			</Show>

			<Modal open={createdKey() !== null} onClose={() => setCreatedKey(null)}>
				<ModalHeader>
					<ModalTitle>ingest key created</ModalTitle>
				</ModalHeader>
				<ModalBody>
					<div class="stack stack-sm">
						<Banner tone="warning" size="compact">
							copy this key now. it won't be shown again.
						</Banner>
						<CodeBlock code={createdKey() ?? ""} />
					</div>
				</ModalBody>
				<ModalFooter>
					<Button
						variant="primary"
						onClick={() => {
							setCreatedKey(null);
							window.location.reload();
						}}
					>
						done
					</Button>
				</ModalFooter>
			</Modal>
		</div>
	);
}
