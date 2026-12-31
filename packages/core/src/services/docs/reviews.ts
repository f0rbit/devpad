/**
 * @module core/services/docs/reviews
 *
 * v2.4 (task A4.6) — the reviews-pending aggregate: one typed shape across
 * every source of "a human needs to look at this" — pending signoff
 * checkpoints, open blocking annotation threads, pending pipeline manual
 * gates, and pending scanner diffs. Powers the agent's "what's blocking me
 * on a human", the "Waiting on you" UI and the terminal inbox from one
 * source. Scoped to the requesting user's own tasks/projects — never
 * cross-user.
 */

import type { InboxProjectRef, InboxTaskRef } from "@devpad/schema/inbox";
import { type ReviewItem, resolved_gates } from "@devpad/schema/validation";
import {
	annotation_thread,
	document,
	pipeline_package,
	pipeline_run,
	project,
	signoff,
	task,
	task_link,
	todo_updates,
} from "@devpad/schema/database/schema";
import type { Database } from "@devpad/schema/database/types";
import { ok, type Result } from "@f0rbit/corpus";
import { and, eq, isNull, ne, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { batchedQuery } from "../batch.js";
import type { ServiceError } from "../errors.js";
import { open_human_task } from "../graph/human-tasks.js";
import { live_or_no_project } from "../graph/live-project.js";
import { extract_repo_from_url } from "../pipelines/oidc.js";
import { is_operator, type Operators } from "../pipelines/operators.js";
import { project_path } from "../project-path.js";

/** A review-queue item plus what the terminal inbox needs to list it. */
export type Waiting = {
	item: ReviewItem;
	/** Identifies this wait: a run that waits again at a later stage gets a new one. */
	subject: string;
	/** A one-line title that reads on its own, outside the project's page. */
	label: string;
	project: InboxProjectRef | null;
	/** The approval task a sign-off is decided on, so it is not listed a second time as a task. */
	task: InboxTaskRef | null;
};

const mapped_repo = sql<
	string | null
>`(SELECT s.repo FROM github_repo_sync s WHERE s.project_id = ${project.id} AND s.removed_at IS NULL LIMIT 1)`;

type ProjectColumns = { id: string | null; slug: string | null; repo: string | null; repo_url: string | null };

const project_ref = ({ id, slug, repo, repo_url }: ProjectColumns): InboxProjectRef | null => {
	if (id === null || slug === null) return null;
	return { id, slug, repo: repo ?? (repo_url === null ? null : extract_repo_from_url(repo_url)) };
};

const prefixed = (prefix: string | null, text: string): string => (prefix === null ? text : `${prefix}: ${text}`);

async function pending_signoffs(db: Database, owner_id: string): Promise<Waiting[]> {
	const subject = alias(task, "subject_task");
	const rows = await db
		.select({
			id: signoff.id,
			subject_kind: signoff.subject_kind,
			subject_id: signoff.subject_id,
			checkpoint: signoff.checkpoint,
			created_at: signoff.created_at,
			project_id: task.project_id,
			owner_id: task.owner_id,
			task_id: task.id,
			task_title: task.title,
			project_slug: project.project_id,
			repo: mapped_repo,
			repo_url: project.repo_url,
			subject_stage: subject.stage,
			subject_title: subject.title,
			doc_title: document.title,
		})
		.from(signoff)
		.innerJoin(task, eq(signoff.task_id, task.id))
		.leftJoin(project, eq(task.project_id, project.id))
		.leftJoin(
			subject,
			and(eq(signoff.subject_id, subject.id), eq(subject.project_id, task.project_id), eq(subject.deleted, false)),
		)
		.leftJoin(document, and(eq(signoff.subject_id, document.id), eq(document.project_id, task.project_id)))
		.where(
			and(
				isNull(signoff.decision),
				eq(task.owner_id, owner_id),
				eq(task.deleted, false),
				live_or_no_project("project"),
			),
		);

	return rows.map((row) => {
		// v2.4 (B3.3) — a real UI page, not a placeholder: `doc_version`
		// signoffs deep-link into the docs tab with the document pre-selected
		// (DocViewer's verdict bar decides it); `stage` signoffs deep-link
		// into the outline zoomed on the gated task (the SDLC stepper's
		// checkpoint card decides it there). `pipeline_gate` has its own
		// existing pipeline-run UI, not this doc-review surface.
		const path =
			row.project_slug === null
				? "/todo"
				: project_path(
						row.project_slug,
						row.subject_kind === "doc_version"
							? `/docs?doc=${row.subject_id}`
							: // Only a subject at plan or review has a checkpoint card; otherwise decide on the approval task.
								`/work?node=${row.subject_stage === "plan" || row.subject_stage === "review" ? row.subject_id : row.task_id}`,
					);
		const name = row.doc_title ?? row.subject_title ?? `${row.subject_kind}/${row.subject_id}`;
		return {
			item: {
				kind: "signoff",
				subject_id: row.id,
				task_id: row.task_id,
				title: `${row.checkpoint} checkpoint — ${row.subject_kind}/${row.subject_id}`,
				project_id: row.project_id,
				created_at: row.created_at,
				path,
			},
			subject: row.id,
			label: prefixed(row.project_slug, `${row.checkpoint} sign-off - ${name}`),
			project: project_ref({ id: row.project_id, slug: row.project_slug, repo: row.repo, repo_url: row.repo_url }),
			task: { id: row.task_id, title: row.task_title, url: path },
		};
	});
}

async function pending_blocking_annotations(db: Database, owner_id: string): Promise<Waiting[]> {
	const rows = await db
		.select({
			thread_id: annotation_thread.thread_id,
			document_id: annotation_thread.document_id,
			created_at: annotation_thread.created_at,
			project_id: document.project_id,
			doc_title: document.title,
			owner_id: project.owner_id,
			project_slug: project.project_id,
			repo: mapped_repo,
			repo_url: project.repo_url,
		})
		.from(annotation_thread)
		.innerJoin(document, eq(annotation_thread.document_id, document.id))
		.innerJoin(project, eq(document.project_id, project.id))
		.where(
			and(
				eq(annotation_thread.blocking, true),
				ne(annotation_thread.status, "resolved"),
				eq(project.owner_id, owner_id),
				live_or_no_project("project"),
			),
		);

	return rows.map((row) => ({
		item: {
			kind: "annotation",
			subject_id: row.thread_id,
			title: `Blocking thread on "${row.doc_title}"`,
			project_id: row.project_id,
			created_at: row.created_at,
			path: project_path(row.project_slug, `/docs?doc=${row.document_id}`),
		},
		subject: row.thread_id,
		label: `${row.project_slug}: blocking comment on "${row.doc_title}"`,
		project: project_ref({ id: row.project_id, slug: row.project_slug, repo: row.repo, repo_url: row.repo_url }),
		task: null,
	}));
}

/** `current_stage` is the stage a waiting gate LEAVES; the transition key `{from}→{to}` names where it goes. */
const gate_label = (gates: unknown, current_stage: string | null): string => {
	const parsed = resolved_gates.safeParse(gates);
	if (!parsed.success || current_stage === null) return "awaiting approval";
	const key = Object.keys(parsed.data).find((k) => k.startsWith(`${current_stage}→`));
	return key === undefined ? "awaiting approval" : `deploy to ${key.slice(current_stage.length + 1)}`;
};

/** Read from the runs themselves: nothing writes a `pipeline_approval` row until a gate is decided. */
async function pending_pipeline_gates(db: Database, owner_id: string, operators: Operators): Promise<Waiting[]> {
	// The pipelines proxy refuses every write from anyone else, so they have nothing to decide.
	if (!is_operator(operators, owner_id)) return [];
	const rows = await db
		.select({
			run_id: pipeline_run.id,
			current_stage: pipeline_run.current_stage,
			commit_sha: pipeline_run.commit_sha,
			gates: pipeline_run.resolved_gates,
			// The transition into `awaiting_approval` stamps `updated_at`.
			waiting_since: pipeline_run.updated_at,
			project_id: pipeline_package.project_id,
			package_name: pipeline_package.name,
			project_owner_id: project.owner_id,
			project_slug: project.project_id,
			repo: mapped_repo,
			repo_url: project.repo_url,
		})
		.from(pipeline_run)
		.innerJoin(pipeline_package, eq(pipeline_run.package_id, pipeline_package.id))
		.leftJoin(project, eq(pipeline_package.project_id, project.id))
		.where(
			and(
				eq(pipeline_run.status, "awaiting_approval"),
				isNull(pipeline_package.archived_at),
				live_or_no_project("project"),
				or(eq(pipeline_package.owner_id, owner_id), eq(project.owner_id, owner_id)),
			),
		);

	return rows.map((row) => {
		const sha = row.commit_sha === null ? "" : ` (${row.commit_sha.slice(0, 7)})`;
		const wait = gate_label(row.gates, row.current_stage);
		const own_project = row.project_owner_id === owner_id;
		return {
			item: {
				kind: "pipeline_gate",
				subject_id: row.run_id,
				title: `${row.package_name} — ${wait}${sha}`,
				project_id: row.project_id,
				created_at: row.waiting_since,
				// A run page only exists under the caller's own project; otherwise there is nowhere better than the queue.
				path:
					row.project_slug === null || !own_project
						? "/todo"
						: project_path(row.project_slug, `/pipeline/runs/${row.run_id}`),
			},
			subject: `${row.run_id}:${row.current_stage ?? ""}`,
			label: `${row.package_name}: ${wait}${sha}`,
			project: own_project
				? project_ref({ id: row.project_id, slug: row.project_slug, repo: row.repo, repo_url: row.repo_url })
				: null,
			task: null,
		};
	});
}

async function pending_scan_diffs(db: Database, owner_id: string): Promise<Waiting[]> {
	const rows = await db
		.select({
			id: todo_updates.id,
			created_at: todo_updates.created_at,
			project_id: todo_updates.project_id,
			project_name: project.name,
			owner_id: project.owner_id,
			project_slug: project.project_id,
			repo: mapped_repo,
			repo_url: project.repo_url,
		})
		.from(todo_updates)
		.innerJoin(project, eq(todo_updates.project_id, project.id))
		.where(and(eq(todo_updates.status, "PENDING"), eq(project.owner_id, owner_id), live_or_no_project("project")));

	return rows.map((row) => ({
		item: {
			kind: "scan_diff",
			subject_id: String(row.id),
			title: `Scan diff — ${row.project_name}`,
			project_id: row.project_id,
			created_at: row.created_at,
			// A new scan ignores the older pending ones, so the review page shows the one this card is for.
			path: project_path(row.project_slug, "/tasks/update"),
		},
		subject: String(row.id),
		label: `${row.project_name}: scan review`,
		project: project_ref({ id: row.project_id, slug: row.project_slug, repo: row.repo, repo_url: row.repo_url }),
		task: null,
	}));
}

/**
 * devpad-inbox (task 2.3, AD-12) — every open `kind:"human"` task the user
 * owns is a `human_task` review item: its instructions are the task's own
 * description, and `blocks` carries the titles of the alive, open consumer
 * tasks its `blocks` edges point at (an agent waiting on a human reads this
 * as "what's stuck behind me").
 */
async function pending_human_tasks(db: Database, owner_id: string): Promise<ReviewItem[]> {
	const rows = await db
		.select({
			id: task.id,
			title: task.title,
			description: task.description,
			created_at: task.created_at,
			project_id: task.project_id,
			project_slug: project.project_id,
		})
		.from(task)
		.leftJoin(project, eq(task.project_id, project.id))
		.where(and(open_human_task("task", owner_id), live_or_no_project("project")));
	if (rows.length === 0) return [];

	const blocked_rows = await batchedQuery<{ src_id: string; dst_id: string | null; dst_title: string }>(
		rows.map((r) => r.id),
		(condition) =>
			db
				.select({ src_id: task_link.src_id, dst_id: task_link.dst_id, dst_title: task.title })
				.from(task_link)
				.innerJoin(task, eq(task.id, task_link.dst_id))
				.where(
					and(
						condition,
						eq(task_link.kind, "blocks"),
						eq(task_link.deleted, false),
						eq(task.deleted, false),
						ne(task.progress, "COMPLETED"),
					),
				),
		task_link.src_id,
	);

	const blocks_by_id = new Map<string, string[]>();
	for (const row of blocked_rows) {
		if (!row.dst_id) continue;
		const titles = blocks_by_id.get(row.src_id) ?? [];
		titles.push(row.dst_title);
		blocks_by_id.set(row.src_id, titles);
	}

	return rows.map((row) => ({
		kind: "human_task",
		subject_id: row.id,
		title: row.title,
		instructions: row.description,
		project_id: row.project_id,
		created_at: row.created_at,
		blocks: blocks_by_id.get(row.id) ?? [],
		path: row.project_slug === null ? "/todo" : project_path(row.project_slug, `/work?node=${row.id}`),
	}));
}

/**
 * Everything waiting on the user that is not a task of their own (the inbox
 * lists human tasks as `needs_you`). Four statements, three for a
 * non-operator, whatever the data size.
 */
export async function waiting_reviews(db: Database, owner_id: string, operators: Operators): Promise<Waiting[]> {
	const sources = await Promise.all([
		pending_signoffs(db, owner_id),
		pending_blocking_annotations(db, owner_id),
		pending_pipeline_gates(db, owner_id, operators),
		pending_scan_diffs(db, owner_id),
	]);
	return sources.flat();
}

/** Empty state is `ok([])`, never an error — every source query is scoped to `owner_id` up front, so "nothing pending" is the honest common case. */
export async function pending_reviews(
	db: Database,
	owner_id: string,
	operators: Operators,
): Promise<Result<ReviewItem[], ServiceError>> {
	const [waiting, humans] = await Promise.all([
		waiting_reviews(db, owner_id, operators),
		pending_human_tasks(db, owner_id),
	]);

	const items = [...waiting.map((entry) => entry.item), ...humans];
	items.sort((a, b) => a.created_at.localeCompare(b.created_at));
	return ok(items);
}
