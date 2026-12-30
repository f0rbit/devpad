import type { Task, TaskLink } from "@devpad/schema";
import staging_graph from "../../../../../../../tests/e2e/fixtures/staging-devpad-graph.json" with { type: "json" };
import { build_synthetic_graph } from "./synthetic-graph";

/** The project shapes the canvas opening view is tuned against. */

export type Shape = { readonly tasks: readonly Task[]; readonly links: readonly TaskLink[] };

const STAMP = "2026-01-01T00:00:00.000Z";

export const make_task = (id: string, overrides: Partial<Task> = {}): Task => ({
	id,
	title: id,
	kind: "task",
	progress: "UNSTARTED",
	visibility: "PRIVATE",
	priority: "LOW",
	completion_policy: "manual",
	project_id: "project-1",
	owner_id: "owner-1",
	created_at: STAMP,
	updated_at: STAMP,
	goal_id: null,
	description: null,
	start_time: null,
	end_time: null,
	summary: null,
	codebase_task_id: null,
	parent_id: null,
	rank: "",
	rev: 0,
	completed_via: null,
	claimed_by: null,
	claimed_at: null,
	stage: null,
	created_by: "user",
	modified_by: "user",
	protected: false,
	deleted: false,
	...overrides,
});

export const make_link = (src_id: string, dst_id: string, kind: TaskLink["kind"] = "blocks"): TaskLink => ({
	id: `${src_id}->${dst_id}`,
	src_id,
	dst_id,
	kind,
	ref: null,
	note: null,
	created_at: STAMP,
	updated_at: STAMP,
	created_by: "user",
	modified_by: "user",
	protected: false,
	deleted: false,
});

export const HOMELAB_TITLES = [
	"Move the NAS backups offsite",
	"Replace the failing UPS battery",
	"Set up wireguard on the router",
	"Renew the wildcard certificate",
	"Label the patch panel",
	"Pin container image versions",
	"Add disk alerts to the dashboard",
	"Document the restore procedure",
	"Upgrade the hypervisor",
	"Split IoT devices onto a VLAN",
	"Rotate the database passwords",
	"Clean up unused DNS records",
	"Test a cold boot of the rack",
	"Automate photo library sync",
	"Order a spare boot drive",
] as const;

/** 15 tasks with no parents or links: the common real project. */
export const homelab = (): Shape => ({
	tasks: HOMELAB_TITLES.map((title, index) =>
		make_task(`homelab-${String(index).padStart(2, "0")}`, {
			title,
			progress: index === 2 ? "IN_PROGRESS" : "UNSTARTED",
			priority: index % 5 === 0 ? "HIGH" : "LOW",
		}),
	),
	links: [],
});

const MIXED_FREE = [
	"Rotate the API signing key",
	"Tidy the empty states",
	"Polish the mobile header",
	"Audit third party licences",
	"Trim the bundle size",
	"Handle expired sessions gracefully",
	"Upgrade to the new build tool",
	"Review the pricing copy",
	"Write the changelog",
	"Fix the flaky upload test",
	"Add a status page",
	"Compress the hero images",
	"Archive old feature flags",
	"Document the webhook payloads",
	"Sort the settings page",
	"Cache the avatar lookups",
	"Remove the legacy export",
	"Check the favicon sizes",
	"Rename the billing module",
	"Draft the privacy notice",
	"Measure cold start times",
] as const;

/** 28 tasks: a phase with a blocked child, a small milestone tree and 21 unlinked tasks. */
export const mixed = (): Shape => ({
	tasks: [
		make_task("mirror", {
			title: "Ship the GitHub mirror",
			kind: "phase",
			stage: "plan",
			progress: "IN_PROGRESS",
			priority: "HIGH",
		}),
		make_task("replay", {
			title: "Replay failed webhooks",
			parent_id: "mirror",
			progress: "IN_PROGRESS",
			end_time: "2026-12-31T00:00:00.000Z",
		}),
		make_task("receipt", { title: "Record the delivery receipt", parent_id: "mirror", progress: "COMPLETED" }),
		make_task("audit", { title: "Check the retry audit trail", parent_id: "mirror" }),
		make_task("release", { title: "Public beta", kind: "milestone" }),
		make_task("invite", { title: "Invite the first testers", parent_id: "release" }),
		make_task("notes", { title: "Publish the release notes", parent_id: "release" }),
		...MIXED_FREE.map((title, index) =>
			make_task(`free-${String(index).padStart(2, "0")}`, {
				title,
				progress: index < 3 ? "IN_PROGRESS" : "UNSTARTED",
				priority: index % 4 === 3 ? "HIGH" : "LOW",
			}),
		),
	],
	links: [make_link("replay", "audit")],
});

export const staging55 = (): Shape => ({
	tasks: staging_graph.tasks as unknown as Task[],
	links: staging_graph.links as unknown as TaskLink[],
});

export const big500 = (): Shape => build_synthetic_graph(500);
