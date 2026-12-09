import IslandBoundary from "@/components/solid/pipelines/island-boundary";
import { grant_state_of, StatusBadge } from "@devpad/core/ui";
import { getBrowserClient } from "@devpad/core/ui/client";
import type { PipelineGrant } from "@devpad/schema";
import { Banner, Button, DataTable, type DataTableColumn, Empty, Section } from "@f0rbit/ui";
import Check from "lucide-solid/icons/check";
import X from "lucide-solid/icons/x";
import { createSignal, Show } from "solid-js";
import { run_task } from "@/lib/run-task";
import { format_date } from "@/utils/time-utils";

type GrantsListProps = {
	grants: PipelineGrant[];
};

const granted_on = (at: string | null): string | null => (at ? format_date(new Date(at)) : null);

export default function GrantsList(props: GrantsListProps) {
	return (
		<IslandBoundary component="GrantsList">
			<GrantsListContent {...props} />
		</IslandBoundary>
	);
}

function GrantsListContent(props: GrantsListProps) {
	const [grants, setGrants] = createSignal<PipelineGrant[]>(props.grants);
	const [loading, setLoading] = createSignal<string | null>(null);
	const [error, setError] = createSignal<string | null>(null);

	const handleApprove = async (grant: PipelineGrant) => {
		setLoading(grant.id);
		setError(null);
		const client = getBrowserClient();
		const result = await client.pipelines.grants.approve(grant.id);
		if (!result.ok) {
			setError(result.error.message);
		} else {
			// The proxy resolves the approver server-side (`X-Devpad-Actor`);
			// the upstream response carries the authoritative grant row.
			setGrants((prev) => prev.map((g) => (g.id === grant.id ? result.value : g)));
		}
		setLoading(null);
	};

	const handleDeny = async (grant: PipelineGrant) => {
		setLoading(grant.id);
		setError(null);
		const client = getBrowserClient();
		const result = await client.pipelines.grants.deny(grant.id);
		if (!result.ok) {
			setError(result.error.message);
		} else {
			setGrants((prev) => prev.filter((g) => g.id !== grant.id));
		}
		setLoading(null);
	};

	const columns: DataTableColumn<PipelineGrant>[] = [
		{ key: "scope", header: "scope", render: (grant) => <span class="font-mono">{grant.scope}</span> },
		{ key: "stage", header: "stage", render: (grant) => grant.stage_name },
		{
			key: "state",
			header: "state",
			render: (grant) => <StatusBadge kind="grant" value={grant_state_of(grant)} size="sm" />,
		},
		{
			key: "granted",
			header: "granted",
			render: (grant) => <span class="text-faint">{granted_on(grant.granted_at) ?? "—"}</span>,
		},
		{
			key: "actions",
			header: <span class="sr-only">actions</span>,
			label: "actions",
			align: "right",
			render: (grant) => (
				<Show when={grant_state_of(grant) === "pending"}>
					<div class="row row-sm row-end">
						<Button
							size="sm"
							variant="ghost"
							tone="error"
							disabled={loading() === grant.id}
							onClick={() => {
								run_task(handleDeny(grant), { component: "grants-list", action: "deny" });
							}}
						>
							<X size={14} />
							deny
						</Button>
						<Button
							size="sm"
							variant="secondary"
							disabled={loading() === grant.id}
							onClick={() => {
								run_task(handleApprove(grant), { component: "grants-list", action: "approve" });
							}}
						>
							<Check size={14} />
							approve
						</Button>
					</div>
				</Show>
			),
		},
	];

	return (
		<Section title="grants" level={3}>
			<div class="stack stack-sm">
				<Show when={error()}>{(message) => <Banner tone="error" title={message()} />}</Show>
				<Show
					when={grants().length > 0}
					fallback={
						<Empty size="sm" title="no grants" description="No grants have been requested for this package yet." />
					}
				>
					<DataTable
						label="grants"
						data-testid="grants-table"
						rows={grants()}
						rowKey={(grant) => grant.id}
						columns={columns}
					/>
				</Show>
			</div>
		</Section>
	);
}
