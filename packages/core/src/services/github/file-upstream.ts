import { ok, type Result } from "@f0rbit/corpus";
import type { Project, Task } from "@devpad/schema";
import {
	file_upstream_request,
	type FileUpstreamRequest,
	type FileUpstreamResponse,
	type FileUpstreamTaskRef,
	type FileUpstreamWarning,
} from "@devpad/schema/inbox";
import { z } from "zod";
import {
	github_installation,
	github_repo_sync,
	project,
	project_release,
	task,
	task_issue,
} from "@devpad/schema/database/schema";
import type { Database } from "@devpad/schema/database/types";
import { and, count, eq, inArray, isNull, sql } from "drizzle-orm";
import { errors, type ServiceError } from "../errors.js";
import { add_link, get_task_row, type GraphError } from "../graph/graph.js";
import { write_with_event } from "../graph/outbox.js";
import { rank_between } from "../graph/rank.js";
import type { GitHubAppError, GitHubAppProvider } from "./app-provider.js";
import { find_duplicates, type MirrorCandidate } from "./dedupe.js";
import { to_mirror_issue } from "./map.js";
import { MIRROR_CREATE_CAP_DEFAULT, now_iso, type MirrorError, upsert_mirror } from "./mirror.js";
import { normalise_repo_url, tenant_project } from "./repo-map.js";

/**
 * file_upstream (AD-14/AD-22/AD-25) — the ONE service behind
 * `POST /issues/file-upstream`. The target installation is resolved from
 * `github_repo_sync.repo` → a claimed, active installation whose `user_id` is
 * the caller; anything else is a typed `repo_not_installed` error carrying
 * the App install URL, with ZERO provider calls. Dedupe is local D1 only.
 * `issue_create` is called at most once per invocation and never retried;
 * every failure AFTER the issue exists returns `filed_unlinked` (the retry is
 * idempotent via dedupe or `attach_to`, never a second issue).
 *
 * Phase 6: `channel` is recorded as `task_issue.filed_via` (AD-25); the
 * target project resolves through `tenant_project` (H3); the footer (M4)
 * carries no devpad ids and names the consumer repo only when it is public.
 */

export type FileUpstreamError = ServiceError | GitHubAppError | MirrorError | GraphError;

const file_upstream_input_schema = file_upstream_request.extend({
	user_id: z.string().min(1),
	channel: z.enum(["user", "api"]),
});

export type FileUpstreamInput = z.infer<typeof file_upstream_input_schema>;

/** Dedupe scans at most this many open mirrored tasks in the target project. */
export const FILE_UPSTREAM_DEDUPE_CAP = 200;

const install_url_for = (app_slug: string): string => `https://github.com/apps/${app_slug}/installations/new`;

type TargetResolution = {
	repo: string;
	repo_id: number;
	installation_id: number;
	project: Project | null;
};

type ConsumerResolution = {
	task: Task | null;
	project: Project | null;
	/** The consumer's normalised `owner/name` when one is known — the footer's privacy check. */
	repo_full: string | null;
	task_id: string | null;
};

type FiledIssue = { repo: string; number: number; url: string };

export const file_upstream = async (
	db: Database,
	provider: GitHubAppProvider,
	input: FileUpstreamInput,
	app_slug: string,
): Promise<Result<FileUpstreamResponse, FileUpstreamError>> => {
	const parsed = file_upstream_input_schema.safeParse(input);
	if (!parsed.success) {
		return errors.validation({ request: [parsed.error.issues[0]?.message ?? "invalid file_upstream request"] });
	}
	const request: FileUpstreamRequest = parsed.data;
	const caller_user_id = parsed.data.user_id;

	const target = await resolve_target(db, caller_user_id, request.target_repo, app_slug);
	if (!target.ok) return target;

	if (!request.attach_to && request.force_new !== true && target.value.project !== null) {
		const candidate_rows = await dedupe_candidates(db, target.value.project.id);
		const candidates = find_duplicates({ title: request.title, body: request.body }, candidate_rows);
		if (candidates.length > 0) return ok({ kind: "duplicates", candidates });
	}

	const consumer = await resolve_consumer(db, caller_user_id, request.consumer);
	if (!consumer.ok) return consumer;

	return request.attach_to !== undefined
		? attach_flow(db, provider, caller_user_id, input.channel, request, target.value, consumer.value)
		: file_flow(db, provider, caller_user_id, input.channel, request, target.value, consumer.value);
};

// ---------------------------------------------------------------------------
// target resolution — zero provider calls
// ---------------------------------------------------------------------------

const resolve_target = async (
	db: Database,
	caller_user_id: string,
	target_repo: string,
	app_slug: string,
): Promise<Result<TargetResolution, FileUpstreamError>> => {
	const sync_rows = await db
		.select()
		.from(github_repo_sync)
		.where(
			and(sql`lower(${github_repo_sync.repo}) = ${target_repo.toLowerCase()}`, isNull(github_repo_sync.removed_at)),
		);
	if (sync_rows.length === 0) return not_installed(target_repo, app_slug);

	const installations = await db
		.select()
		.from(github_installation)
		.where(
			// inarray-small: rows sharing one repo name across installations are a
			// handful at most (forks of renamed repos), never a bulk set.
			inArray(
				github_installation.installation_id,
				sync_rows.map((row) => row.installation_id),
			),
		);
	const by_id = new Map(installations.map((installation) => [installation.installation_id, installation]));

	for (const row of sync_rows) {
		const installation = by_id.get(row.installation_id);
		if (installation === undefined) continue;
		if (
			installation.user_id !== caller_user_id ||
			installation.deleted_at !== null ||
			installation.suspended_at !== null
		) {
			continue;
		}
		// AD-22 — the mapped target resolves through `tenant_project`; a stale
		// `project_id` from a previous claimant is unmapped, never a write.
		const mapped =
			row.project_id !== null
				? await tenant_project(
						db,
						{ installation_id: row.installation_id, user_id: installation.user_id },
						row.project_id,
					)
				: null;
		return ok({ repo: row.repo, repo_id: row.repo_id, installation_id: row.installation_id, project: mapped });
	}
	return not_installed(target_repo, app_slug);
};

const not_installed = (repo: string, app_slug: string): Result<never, FileUpstreamError> =>
	errors.repoNotInstalled(repo, install_url_for(app_slug));

/** The live project for an already-ownership-gated caller (consumer tasks, human blockers). */
const live_project = async (db: Database, project_id: string, owner_id?: string): Promise<Project | null> => {
	const rows = await db
		.select()
		.from(project)
		.where(
			and(
				eq(project.id, project_id),
				eq(project.deleted, false),
				...(owner_id === undefined ? [] : [eq(project.owner_id, owner_id)]),
			),
		);
	if (rows.length === 0) return null;
	return rows[0];
};

// ---------------------------------------------------------------------------
// dedupe candidates — local D1 only
// ---------------------------------------------------------------------------

const dedupe_candidates = async (db: Database, target_project_id: string): Promise<MirrorCandidate[]> =>
	db
		.select({
			task_id: task.id,
			title: task.title,
			body: task.description,
			repo: task_issue.repo,
			number: task_issue.number,
		})
		.from(task_issue)
		.innerJoin(task, eq(task.id, task_issue.task_id))
		.where(
			and(
				eq(task.project_id, target_project_id),
				eq(task.deleted, false),
				eq(task_issue.state, "open"),
				isNull(task_issue.detached_at),
			),
		)
		.limit(FILE_UPSTREAM_DEDUPE_CAP);

// ---------------------------------------------------------------------------
// consumer resolution
// ---------------------------------------------------------------------------

/**
 * Route-side scope check (task 2.5): the consumer variant's owning project
 * id — the single source of truth for both the pre-flight project-scope
 * gate and the service's own resolution. Unresolvable/unowned → `null`,
 * which a project-scoped key treats as a fail-closed 404.
 */
export const consumer_project_id = async (
	db: Database,
	caller_user_id: string,
	consumer: FileUpstreamRequest["consumer"],
): Promise<string | null> => {
	const resolved = await resolve_consumer(db, caller_user_id, consumer);
	return resolved.ok ? (resolved.value.project?.id ?? null) : null;
};

/**
 * Route-side scope check: the project the TARGET repo maps to (`null` when
 * unmapped or not installed for the caller). A project-scoped key must not
 * create mirror tasks in a project outside its scope.
 */
export const target_project_id = async (
	db: Database,
	caller_user_id: string,
	target_repo: string,
	app_slug: string,
): Promise<string | null> => {
	const resolved = await resolve_target(db, caller_user_id, target_repo, app_slug);
	return resolved.ok ? (resolved.value.project?.id ?? null) : null;
};

const resolve_consumer = async (
	db: Database,
	caller_user_id: string,
	consumer: FileUpstreamRequest["consumer"],
): Promise<Result<ConsumerResolution, FileUpstreamError>> => {
	if ("task_id" in consumer) {
		const row = await get_task_row(db, consumer.task_id);
		if (row === null || row.deleted || row.owner_id !== caller_user_id) {
			return errors.notFound("task", consumer.task_id);
		}
		const owner_project = row.project_id !== null ? await live_project(db, row.project_id, row.owner_id) : null;
		return ok({
			task: row,
			project: owner_project,
			repo_full: owner_project !== null ? normalise_repo_url(owner_project.repo_url) : null,
			task_id: consumer.task_id,
		});
	}
	if ("project_id" in consumer) {
		const rows = await db
			.select()
			.from(project)
			.where(
				and(eq(project.id, consumer.project_id), eq(project.owner_id, caller_user_id), eq(project.deleted, false)),
			);
		if (rows.length === 0) return errors.notFound("project", consumer.project_id);
		const owner_project = rows[0];
		return ok({
			task: null,
			project: owner_project,
			repo_full: normalise_repo_url(owner_project.repo_url),
			task_id: null,
		});
	}

	const resolved = await project_for_consumer_repo(db, caller_user_id, consumer.repo);
	if (resolved === null) {
		// Not `repo_not_installed`: that error means the TARGET repo needs the
		// App (the CLI exits 3 and prints the install URL). A consumer repo with
		// no connected project is a plain not-found.
		return errors.notFound("project", consumer.repo);
	}
	return ok({ task: null, project: resolved, repo_full: normalise_repo_url(consumer.repo), task_id: null });
};

const project_for_consumer_repo = async (
	db: Database,
	caller_user_id: string,
	repo: string,
): Promise<Project | null> => {
	const mapped = await db
		.select({ project })
		.from(github_repo_sync)
		.innerJoin(github_installation, eq(github_installation.installation_id, github_repo_sync.installation_id))
		.innerJoin(project, eq(project.id, github_repo_sync.project_id))
		.where(
			and(
				sql`lower(${github_repo_sync.repo}) = ${repo.toLowerCase()}`,
				isNull(github_repo_sync.removed_at),
				eq(github_installation.user_id, caller_user_id),
				isNull(github_installation.deleted_at),
				eq(project.owner_id, caller_user_id),
				eq(project.deleted, false),
			),
		)
		.limit(1);
	if (mapped.length > 0) return mapped[0].project;

	const normalised = normalise_repo_url(repo);
	if (normalised === null) return null;
	const unkeyed = await db
		.select()
		.from(project)
		.where(and(eq(project.owner_id, caller_user_id), eq(project.deleted, false)));
	return unkeyed.find((row) => normalise_repo_url(row.repo_url) === normalised) ?? null;
};

// ---------------------------------------------------------------------------
// filing + attaching
// ---------------------------------------------------------------------------

const file_flow = async (
	db: Database,
	provider: GitHubAppProvider,
	caller_user_id: string,
	channel: "user" | "api",
	request: FileUpstreamRequest,
	target: TargetResolution,
	consumer: ConsumerResolution,
): Promise<Result<FileUpstreamResponse, FileUpstreamError>> => {
	const warnings = await released_warnings(db, request.complete_on, target);

	const body = `${request.body}${request.body.length > 0 ? "\n\n---\n" : ""}${await footer(db, consumer)}`;
	const created = await provider.issue_create(String(target.installation_id), {
		repo: target.repo,
		title: request.title,
		body,
	});
	if (!created.ok) return created;
	const filed: FiledIssue = { repo: target.repo, number: created.value.number, url: created.value.html_url };

	let mirror_task: Task | null = null;
	if (target.project !== null) {
		const mirrored = await upsert_mirror(
			db,
			{ installation_id: target.installation_id, user_id: caller_user_id },
			to_mirror_issue(created.value, { repo_id: target.repo_id, repo: target.repo }),
			target.project,
			// User-initiated (like backfill): exempt from the webhook abuse cap.
			{ origin: "backfill", create_cap: MIRROR_CREATE_CAP_DEFAULT, filed_via: channel },
		);
		if (!mirrored.ok) return ok(unlinked_response(filed, null, null, warnings));
		mirror_task = "task" in mirrored.value ? mirrored.value.task : null;
		if (mirror_task !== null) await set_complete_on(db, mirror_task.id, request.complete_on);
	}

	const consumer_task = await ensure_consumer_task(db, consumer, target, filed.number);
	if (!consumer_task.ok) return ok(unlinked_response(filed, mirror_task, null, warnings));

	if (mirror_task !== null) {
		const link = await add_link(db, { src_id: mirror_task.id, dst_id: consumer_task.value.id, kind: "blocks" });
		if (!link.ok) return ok(unlinked_response(filed, mirror_task, consumer_task.value, warnings));
	}

	const human = await ensure_human_task(db, request, consumer_task.value);
	if (!human.ok) return ok(unlinked_response(filed, mirror_task, consumer_task.value, warnings));

	if (mirror_task === null) {
		// AD-14 — the target repo maps to no project, so the mirror/link step
		// cannot complete; the issue exists and the consumer task records it.
		return ok(unlinked_response(filed, null, consumer_task.value, warnings));
	}
	return ok({
		kind: "filed",
		task: task_ref(mirror_task),
		issue: issue_ref(filed.repo, filed.number),
		issue_url: filed.url,
		consumer_task: task_ref(consumer_task.value),
		warnings,
	});
};

const attach_flow = async (
	db: Database,
	provider: GitHubAppProvider,
	caller_user_id: string,
	channel: "user" | "api",
	request: FileUpstreamRequest,
	target: TargetResolution,
	consumer: ConsumerResolution,
): Promise<Result<FileUpstreamResponse, FileUpstreamError>> => {
	const attach_to = request.attach_to;
	if (attach_to === undefined) return errors.badRequest("attach_to is required for the attach flow");
	if (attach_to.repo.toLowerCase() !== request.target_repo.toLowerCase()) {
		return errors.badRequest(`attach_to.repo must be the target repo ${target.repo}`);
	}

	const warnings = await released_warnings(db, request.complete_on, target);
	const attach = await resolve_attach_mirror(db, provider, caller_user_id, channel, target, attach_to.number);
	if (!attach.ok) return attach;
	if (attach.value.task !== null) await set_complete_on(db, attach.value.task.id, request.complete_on);
	const mirror_task = attach.value.task;
	if (mirror_task === null) return errors.storeError("attach_mirror", "the attached issue has no mirror task");

	const consumer_task = await ensure_consumer_task(db, consumer, target, attach_to.number);
	if (!consumer_task.ok) return consumer_task;

	const link = await add_link(db, { src_id: mirror_task.id, dst_id: consumer_task.value.id, kind: "blocks" });
	if (!link.ok) {
		return ok(
			unlinked_response(
				{ repo: target.repo, number: attach_to.number, url: attach.value.url },
				mirror_task,
				consumer_task.value,
				warnings,
			),
		);
	}

	const human = await ensure_human_task(db, request, consumer_task.value);
	if (!human.ok) {
		return ok(
			unlinked_response(
				{ repo: target.repo, number: attach_to.number, url: attach.value.url },
				mirror_task,
				consumer_task.value,
				warnings,
			),
		);
	}

	return ok({
		kind: "attached",
		task: task_ref(mirror_task),
		issue: issue_ref(target.repo, attach_to.number),
		issue_url: attach.value.url,
		consumer_task: task_ref(consumer_task.value),
		warnings,
	});
};

type AttachMirror = { task: Task | null; url: string };

/**
 * The mirror behind `attach_to` — an already-mirrored issue reuses its task;
 * an unmirrored one is fetched (`issue_get`, the attach flow's single
 * provider call) and mirrored into the target project.
 */
const resolve_attach_mirror = async (
	db: Database,
	provider: GitHubAppProvider,
	caller_user_id: string,
	channel: "user" | "api",
	target: TargetResolution,
	number: number,
): Promise<Result<AttachMirror, FileUpstreamError>> => {
	const rows = await db
		.select()
		.from(task_issue)
		.where(
			and(
				eq(task_issue.repo_id, target.repo_id),
				eq(task_issue.number, number),
				eq(task_issue.installation_id, target.installation_id),
				isNull(task_issue.detached_at),
			),
		);
	if (rows.length > 0) {
		const existing = rows[0];
		const task_row = await get_task_row(db, existing.task_id);
		// Tenant gate: a mirror written by someone else's installation (or
		// owned by another user) is never attachable or modifiable.
		if (task_row === null || task_row.deleted || task_row.owner_id !== caller_user_id) {
			return errors.notFound("task_issue", `${target.repo}#${String(number)}`);
		}
		return ok({ task: task_row, url: existing.url });
	}

	if (target.project === null) return errors.notFound("task_issue", `${target.repo}#${String(number)}`);
	const issue = await provider.issue_get(String(target.installation_id), { repo: target.repo, number });
	if (!issue.ok) return issue;
	const mirrored = await upsert_mirror(
		db,
		{ installation_id: target.installation_id, user_id: caller_user_id },
		to_mirror_issue(issue.value, { repo_id: target.repo_id, repo: target.repo }),
		target.project,
		{ origin: "backfill", create_cap: MIRROR_CREATE_CAP_DEFAULT, filed_via: channel },
	);
	if (!mirrored.ok) return mirrored;
	const task_row = "task" in mirrored.value ? mirrored.value.task : null;
	if (task_row === null) return errors.notFound("task_issue", `${target.repo}#${String(number)}`);
	return ok({ task: task_row, url: issue.value.html_url });
};

// ---------------------------------------------------------------------------
// consumer task + human blocker
// ---------------------------------------------------------------------------

const ensure_consumer_task = async (
	db: Database,
	consumer: ConsumerResolution,
	target: TargetResolution,
	number: number,
): Promise<Result<Task, FileUpstreamError>> => {
	if (consumer.task !== null) return ok(consumer.task);
	if (consumer.project === null) return errors.notFound("project", target.repo);
	return create_task(db, consumer.project, {
		title: `waiting on ${target.repo}#${String(number)}`,
		description: null,
		kind: "task",
	});
};

const ensure_human_task = async (
	db: Database,
	request: FileUpstreamRequest,
	consumer_task: Task,
): Promise<Result<Task | null, FileUpstreamError>> => {
	const needs_human = request.needs_human;
	if (needs_human === undefined || consumer_task.project_id === null) return ok(null);
	const owner_project = await live_project(db, consumer_task.project_id, consumer_task.owner_id);
	if (owner_project === null) return ok(null);
	const human = await create_task(db, owner_project, {
		title: needs_human.title,
		description: needs_human.instructions,
		kind: "human",
	});
	if (!human.ok) return human;
	const link = await add_link(db, { src_id: human.value.id, dst_id: consumer_task.id, kind: "blocks" });
	if (!link.ok) return link;
	return human;
};

type TaskSeed = { title: string; description: string | null; kind: "task" | "human" };

const create_task = async (
	db: Database,
	owner_project: Project,
	seed: TaskSeed,
): Promise<Result<Task, FileUpstreamError>> => {
	const id = `task_${crypto.randomUUID()}`;
	const rank = await next_root_rank(db, owner_project.id);
	const written = await write_with_event(
		db,
		async (): Promise<Result<{ task: Task }, FileUpstreamError>> => {
			const inserted = await db
				.insert(task)
				.values({
					id,
					owner_id: owner_project.owner_id,
					project_id: owner_project.id,
					title: seed.title,
					description: seed.description,
					parent_id: null,
					rank,
					kind: seed.kind,
					created_by: "api",
					modified_by: "api",
					updated_at: now_iso(),
				})
				.returning();
			if (inserted.length === 0) return errors.dbError("file_upstream task insert returned no row");
			return ok({ task: inserted[0] });
		},
		(value) => ({
			kind: "task.created",
			subject_id: value.task.id,
			project_id: value.task.project_id,
			actor: "api",
			payload: { kind: "task.created", title: value.task.title },
		}),
	);
	if (!written.ok) return written;
	return ok(written.value.task);
};

/** Appends after the project's last ranked root task (same pattern as the mirror writer). */
const next_root_rank = async (db: Database, project_id: string): Promise<string> => {
	const rows = await db.all<{ rank: string }>(
		sql`SELECT rank FROM task WHERE project_id = ${project_id} AND parent_id IS NULL AND deleted = 0 ORDER BY rank DESC LIMIT 1`,
	);
	const top = rows[0]?.rank ?? null;
	return rank_between(top === "" ? null : top, null);
};

// ---------------------------------------------------------------------------
// shared bits
// ---------------------------------------------------------------------------

/**
 * M4 — the filed issue's footer carries NO devpad ids. The consumer repo is
 * named only when its sync row says `private = false`; unknown privacy is
 * treated as private. Nothing on GitHub parses the footer — the link back
 * lives only in devpad's `blocks` edge.
 */
const footer = async (db: Database, consumer: ConsumerResolution): Promise<string> => {
	if (consumer.repo_full === null) return "Filed via devpad";
	const rows = await db
		.select({ repo: github_repo_sync.repo })
		.from(github_repo_sync)
		.where(and(sql`lower(${github_repo_sync.repo}) = ${consumer.repo_full}`, eq(github_repo_sync.private, false)))
		.limit(1);
	return rows.length === 0 ? "Filed via devpad" : `Filed via devpad from ${rows[0].repo}`;
};

/** AD-13 — the released-mode caveat comes from `project_release` only, with zero GitHub calls. */
const released_warnings = async (
	db: Database,
	complete_on: FileUpstreamRequest["complete_on"],
	target: TargetResolution,
): Promise<FileUpstreamWarning[]> => {
	if (complete_on !== "released" || target.project === null) return [];
	const rows = await db
		.select({ total: count() })
		.from(project_release)
		.where(eq(project_release.project_id, target.project.id));
	return (rows[0]?.total ?? 0) === 0 ? ["no_releases_seen"] : [];
};

const set_complete_on = async (db: Database, task_id: string, complete_on: FileUpstreamRequest["complete_on"]) => {
	if (complete_on === "closed") return;
	await db.update(task_issue).set({ complete_on }).where(eq(task_issue.task_id, task_id));
};

const task_ref = (value: Task): FileUpstreamTaskRef => ({ id: value.id, title: value.title });

const issue_ref = (repo: string, number: number) => ({ type: "issue" as const, repo, number });

const unlinked_response = (
	filed: FiledIssue,
	mirror_task: Task | null,
	consumer_task: Task | null,
	warnings: FileUpstreamWarning[],
): FileUpstreamResponse => ({
	kind: "filed_unlinked",
	task: mirror_task === null ? null : task_ref(mirror_task),
	issue: issue_ref(filed.repo, filed.number),
	issue_url: filed.url,
	consumer_task: consumer_task === null ? null : task_ref(consumer_task),
	warnings,
});
