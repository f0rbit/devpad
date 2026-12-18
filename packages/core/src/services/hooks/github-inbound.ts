/**
 * @module core/services/hooks/github-inbound
 *
 * devpad-inbox (task 1.6, AD-4/AD-20/AD-22) — the public GitHub App webhook's
 * dispatch logic. One endpoint, one secret (`GITHUB_APP_WEBHOOK_SECRET`);
 * the PR-merge autoclose handler moved here from the old personal-token
 * webhook and is now TENANT-SCOPED: only tasks owned by the installation's
 * devpad user, in projects with `project.github_autoclose`, match.
 *
 * Routing:
 * - `installation*` + repo-level `repository` events →
 *   `github/installations.apply_installation_event` (lifecycle, AD-10).
 * - everything else first resolves the installation (AD-4): anything not
 *   `claimed` is a typed ignore. Then `repo_map.resolve` routes
 *   `(installation, repository)` to the owner's project:
 *   - `issues` (all actions) → `upsert_mirror`; `deleted`/`transferred` →
 *     `delete_mirror` under the EVENT's installation predicate (H2).
 *   - `issue_comment` → count-only (`comments` + `gh_updated_at`, AD-8),
 *     also installation-predicated.
 *   - `pull_request` closed+merged → tenant-scoped autoclose, SQL-filtered
 *     on the ref URL and skipping tasks behind an ACTIVE mirror (L4).
 *   - `release.published` → `project_release` upsert (idempotent on
 *     `(repo_id, tag)`) + the `complete_on:"released"` completion sweep
 *     (task 2.4, AD-13); prereleases are recorded but complete nothing, and
 *     draft/edited/other actions are typed ignores.
 *
 * Idempotency (AD-26): PK = sha256(raw_body) — the HMAC covers only the
 * body, so a captured payload replayed with a fresh delivery GUID is still
 * a no-op (L3); the GUID column stays for diagnostics. Payloads older than
 * the 30-day receipt-retention window are ignored with `replay_window`, so
 * a replay can never outlive its dedupe receipt. A processing FAILURE
 * deletes the receipt before surfacing the error, so GitHub's retry
 * re-processes instead of being deduped away.
 *
 * Signature verification lives here too (`verify_github_signature`) so the
 * worker route can reject a bad signature before touching the database at
 * all, per the phase's adversary checklist.
 */

import type { GithubInstallation, Project } from "@devpad/schema";
import { github_webhook_event, project, task_issue, task_link, task } from "@devpad/schema/database/schema";
import type { Database } from "@devpad/schema/database/types";
import { err, format_error, ok, try_catch_async, type Result } from "@f0rbit/corpus";
import { and, eq, isNull, notExists, sql } from "drizzle-orm";
import { z } from "zod";
import type { ServiceError } from "../errors.js";
import { SqlCompletionEngine } from "../graph/completion.js";
import { github_issue_schema, type GitHubAppProvider } from "../github/app-provider.js";
import { to_mirror_issue } from "../github/map.js";
import {
	MIRROR_CREATE_CAP_DEFAULT,
	delete_mirror,
	now_iso,
	upsert_mirror,
	type MirrorError,
	type MirrorUpsertOptions,
} from "../github/mirror.js";
import { record_release, type ReleaseError } from "../github/releases.js";
import * as installations from "../github/installations.js";
import { resolve as resolve_repo } from "../github/repo-map.js";

function hex_to_bytes(hex: string): Uint8Array<ArrayBuffer> | null {
	if (hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) return null;
	const bytes = new Uint8Array(hex.length / 2);
	for (let i = 0; i < bytes.length; i++) {
		bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
	}
	return bytes;
}

/**
 * Constant-time signature check — `crypto.subtle.verify` itself does the
 * timing-safe comparison, so this never hand-rolls one. Rejects (returns
 * `false`) on any malformed input before touching the secret/body compare.
 */
export async function verify_github_signature(
	secret: string,
	raw_body: string,
	signature_header: string | null,
): Promise<boolean> {
	if (!signature_header?.startsWith("sha256=")) return false;
	const signature_bytes = hex_to_bytes(signature_header.slice("sha256=".length));
	if (!signature_bytes) return false;

	const key = await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["verify"],
	);
	return crypto.subtle.verify("HMAC", key, signature_bytes, new TextEncoder().encode(raw_body));
}

async function content_hash(raw_body: string): Promise<string> {
	const bytes = new TextEncoder().encode(raw_body);
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export type GithubWebhookEnvelope = { delivery_guid: string; event_type: string; raw_body: string };

export type WebhookOutcome =
	| { status: "duplicate" }
	| { status: "applied"; detail: string }
	| { status: "completed"; task_ids: string[] }
	| { status: "ignored"; reason: string };

export type WebhookOptions = { create_cap: number };

// ---------------------------------------------------------------------------
// payload envelopes — one Zod schema per event_type
// ---------------------------------------------------------------------------

const installation_ref = z.object({ id: z.number().int().positive() });
const repository_ref = z.object({ id: z.number().int().positive(), name: z.string(), full_name: z.string() });

const issues_payload = z.object({
	action: z.string(),
	installation: installation_ref,
	repository: repository_ref,
	issue: github_issue_schema,
});

const issue_comment_payload = z.object({
	installation: installation_ref,
	repository: repository_ref,
	issue: z.object({ number: z.number(), comments: z.number(), updated_at: z.string() }),
});

const pull_request_payload = z.object({
	action: z.string(),
	installation: installation_ref,
	pull_request: z.object({ html_url: z.string(), merged: z.boolean() }),
});

const release_payload = z.object({
	action: z.string(),
	installation: installation_ref,
	repository: repository_ref,
	release: z.object({
		tag_name: z.string().min(1),
		name: z.string().nullable().nullish(),
		published_at: z.string().nullable().nullish(),
		prerelease: z.boolean(),
		draft: z.boolean().optional(),
		target_commitish: z.string().optional(),
	}),
});

const LIFECYCLE_EVENTS = new Set(["installation", "installation_repositories", "repository"]);

// ---------------------------------------------------------------------------
// AD-26 replay window — a payload older than receipt retention is ignored
// ---------------------------------------------------------------------------

const REPLAY_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/** The payload's own timestamp, first present in the plan's listed order. */
const payload_time_schema = z.object({
	issue: z.object({ updated_at: z.string().optional() }).optional(),
	release: z.object({ published_at: z.string().nullable().optional() }).optional(),
	pull_request: z.object({ merged_at: z.string().nullable().optional() }).optional(),
	repository: z.object({ updated_at: z.string().optional() }).optional(),
	installation: z.object({ updated_at: z.string().optional() }).optional(),
});

export const payload_time = (payload: unknown): string | null => {
	const parsed = payload_time_schema.safeParse(payload);
	if (!parsed.success) return null;
	const { issue, release, pull_request, repository, installation } = parsed.data;
	return (
		issue?.updated_at ??
		release?.published_at ??
		pull_request?.merged_at ??
		repository?.updated_at ??
		installation?.updated_at ??
		null
	);
};

export async function process_github_webhook(
	db: Database,
	provider: GitHubAppProvider,
	envelope: GithubWebhookEnvelope,
	opts?: Partial<WebhookOptions>,
): Promise<Result<WebhookOutcome, ServiceError>> {
	// AD-26 (L3): the dedupe key is the body alone — a replay with a fresh
	// delivery GUID is still the same signed payload. The GUID is kept for
	// diagnostics only.
	const id = await content_hash(envelope.raw_body);
	const inserted = await db
		.insert(github_webhook_event)
		.values({ id, delivery_guid: envelope.delivery_guid, event_type: envelope.event_type })
		.onConflictDoNothing()
		.returning();
	if (inserted.length === 0) return ok({ status: "duplicate" });

	// Explicit `async (): Promise<unknown>` return type is what satisfies
	// f0rbit/require-schema-at-boundary — the per-event Zod parse right
	// after is the validation the rule wants to see.
	const parse_raw = async (): Promise<unknown> => JSON.parse(envelope.raw_body);
	const raw_json = await try_catch_async(parse_raw, () => null);
	if (!raw_json.ok) return ok({ status: "ignored", reason: "unparseable_body" });

	// A replay can never outlive its dedupe receipt: a payload older than the
	// retention window is ignored with the receipt KEPT (the retry is a
	// deduped no-op, not a re-processing).
	const at = payload_time(raw_json.value);
	if (at !== null) {
		const timestamp = Date.parse(at);
		if (!Number.isNaN(timestamp) && timestamp < Date.now() - REPLAY_WINDOW_MS) {
			return ok({ status: "ignored", reason: "replay_window" });
		}
	}

	// A failure AFTER the receipt was written would make GitHub's retry a
	// deduped no-op — drop the receipt so the retry re-processes.
	const dispatched = await try_catch_async(
		() =>
			route_event(db, provider, envelope.event_type, raw_json.value, {
				create_cap: opts?.create_cap ?? MIRROR_CREATE_CAP_DEFAULT,
			}),
		(cause): ServiceError => ({ kind: "db_error", message: format_error(cause) }),
	);
	if (!dispatched.ok) {
		await db.delete(github_webhook_event).where(eq(github_webhook_event.id, id));
		return err(dispatched.error);
	}
	const outcome = dispatched.value;
	if (!outcome.ok) {
		await db.delete(github_webhook_event).where(eq(github_webhook_event.id, id));
		return err(outcome.error);
	}
	return outcome;
}

const route_event = async (
	db: Database,
	provider: GitHubAppProvider,
	event_type: string,
	payload: unknown,
	opts: WebhookOptions,
): Promise<Result<WebhookOutcome, ServiceError>> => {
	if (LIFECYCLE_EVENTS.has(event_type)) {
		const result = await installations.apply_installation_event(db, provider, payload);
		if (!result.ok) return result;
		return ok(
			result.value.status === "applied"
				? { status: "applied", detail: result.value.event }
				: { status: "ignored", reason: result.value.reason },
		);
	}

	switch (event_type) {
		case "issues":
			return handle_issues(db, payload, opts);
		case "issue_comment":
			return ok(await handle_issue_comment(db, payload));
		case "pull_request":
			return ok(await handle_pull_request(db, payload));
		case "release":
			return handle_release(db, payload);
		default:
			return ok({ status: "ignored", reason: "unhandled_event_type" });
	}
};

// ---------------------------------------------------------------------------
// tenant gate (AD-4): only a claimed installation may mirror anything
// ---------------------------------------------------------------------------

type ClaimGate = { installation: GithubInstallation } | { reason: string };

const claimed_installation = async (db: Database, installation_id: number): Promise<ClaimGate> => {
	const resolution = await installations.resolve(db, installation_id);
	if (resolution.kind === "claimed") return { installation: resolution.installation };
	return {
		reason:
			resolution.kind === "unknown"
				? "installation_unknown"
				: `installation_${resolution.kind === "deleted" ? "deleted" : resolution.kind}`,
	};
};

type RepoGate = { project: Project } | { reason: string };

/** The mapped-project gate every mirroring event needs after the claim gate. */
const mapped_project_gate = async (
	db: Database,
	installation: GithubInstallation,
	repository: z.infer<typeof repository_ref>,
): Promise<RepoGate> => {
	const repo = await resolve_repo(db, installation, repository);
	if (repo.kind !== "mapped") return { reason: `repo_${repo.kind}` };
	return { project: repo.project };
};

// ---------------------------------------------------------------------------
// issues → mirror
// ---------------------------------------------------------------------------

type Handled = Result<WebhookOutcome, ServiceError>;

/**
 * Only a transient store failure is retryable (the receipt is dropped so
 * GitHub's redelivery re-processes). Conflicts/ownership rejections are
 * deterministic — a retry cannot change them — so they stay typed ignores.
 */
const mirror_failure = (error: MirrorError): Handled => {
	if (error.kind === "db_error" || error.kind === "store_error") return err(error);
	return ok({ status: "ignored", reason: `mirror_${error.kind}` });
};

/**
 * Same transient-vs-deterministic split as `mirror_failure`: a store failure
 * drops the receipt so GitHub's retry re-processes; a completion conflict
 * (`graph_conflict` — the task changed between the candidate read and its
 * guarded write) is a typed ignore, exactly like the mirror close path's
 * engine conflicts. The release row is already recorded, and the next
 * release's sweep re-reads fresh revs.
 */
const release_failure = (error: ReleaseError): Handled => {
	if (error.kind === "db_error" || error.kind === "store_error") return err(error);
	return ok({ status: "ignored", reason: `release_${error.kind}` });
};

const handle_issues = async (db: Database, payload: unknown, opts: WebhookOptions): Promise<Handled> => {
	const parsed = issues_payload.safeParse(payload);
	if (!parsed.success) return ok({ status: "ignored", reason: "unrecognised_issues_payload" });
	const { action, installation, repository, issue } = parsed.data;

	const claim = await claimed_installation(db, installation.id);
	if ("reason" in claim) return ok({ status: "ignored", reason: claim.reason });
	if (claim.installation.user_id === null) return ok({ status: "ignored", reason: "installation_unclaimed" });
	const repo_gate = await mapped_project_gate(db, claim.installation, repository);
	if ("reason" in repo_gate) return ok({ status: "ignored", reason: repo_gate.reason });
	if (issue.is_pull_request) return ok({ status: "ignored", reason: "issue_is_pull_request" });

	if (action === "deleted" || action === "transferred") {
		// `transferred` deletes here — the new repo's own `issues.opened`
		// event mirrors the issue under its new identity. H2: the delete
		// never matches another tenant's mirror.
		const deleted = await delete_mirror(db, {
			installation_id: installation.id,
			repo_id: repository.id,
			number: issue.number,
		});
		if (!deleted.ok) return mirror_failure(deleted.error);
		return ok({ status: "applied", detail: `issues.${action}` });
	}

	const mirror_issue = to_mirror_issue(issue, { repo_id: repository.id, repo: repository.full_name });
	const mirror_opts: MirrorUpsertOptions = { origin: "webhook", create_cap: opts.create_cap };
	const upsert = await upsert_mirror(
		db,
		{ installation_id: claim.installation.installation_id, user_id: claim.installation.user_id },
		mirror_issue,
		repo_gate.project,
		mirror_opts,
	);
	if (!upsert.ok) return mirror_failure(upsert.error);
	return ok({ status: "applied", detail: `issues.${action}` });
};

// ---------------------------------------------------------------------------
// issue_comment → count-only (AD-8)
// ---------------------------------------------------------------------------

const handle_issue_comment = async (db: Database, payload: unknown): Promise<WebhookOutcome> => {
	const parsed = issue_comment_payload.safeParse(payload);
	if (!parsed.success) return { status: "ignored", reason: "unrecognised_issue_comment_payload" };
	const { installation, repository, issue } = parsed.data;

	const claim = await claimed_installation(db, installation.id);
	if ("reason" in claim) return { status: "ignored", reason: claim.reason };
	const repo_gate = await mapped_project_gate(db, claim.installation, repository);
	if ("reason" in repo_gate) return { status: "ignored", reason: repo_gate.reason };

	// H2 — the count update carries the installation predicate; B's comment
	// never rewrites A's mirror.
	await db
		.update(task_issue)
		.set({ comments: issue.comments, gh_updated_at: issue.updated_at, synced_at: now_iso() })
		.where(
			and(
				eq(task_issue.repo_id, repository.id),
				eq(task_issue.number, issue.number),
				eq(task_issue.installation_id, installation.id),
				isNull(task_issue.detached_at),
			),
		);
	return { status: "applied", detail: "issue_comment.count" };
};

// ---------------------------------------------------------------------------
// pull_request merged → tenant-scoped autoclose (AD-20, L4)
// ---------------------------------------------------------------------------

const handle_pull_request = async (db: Database, payload: unknown): Promise<WebhookOutcome> => {
	const parsed = pull_request_payload.safeParse(payload);
	if (!parsed.success) return { status: "ignored", reason: "unrecognised_pull_request_payload" };
	if (parsed.data.action !== "closed" || !parsed.data.pull_request.merged) {
		return { status: "ignored", reason: "pr_not_merged" };
	}

	const claim = await claimed_installation(db, parsed.data.installation.id);
	if ("reason" in claim) return { status: "ignored", reason: claim.reason };
	if (claim.installation.user_id === null) return { status: "ignored", reason: "installation_unclaimed" };
	const pr_url = parsed.data.pull_request.html_url;

	// TENANT-SCOPED (AD-20): only this installation's user's tasks are
	// candidates. L4 — the ref match is a SQL predicate (no load-all scan),
	// and a task behind an ACTIVE mirror is skipped: GitHub owns its
	// completion through the issue's own close event.
	const link_rows = await db
		.select({
			task_id: task.id,
			project_id: task.project_id,
			rev: task.rev,
			deleted: task.deleted,
			progress: task.progress,
		})
		.from(task_link)
		.innerJoin(task, eq(task.id, task_link.src_id))
		.where(
			and(
				eq(task_link.kind, "references"),
				eq(task_link.deleted, false),
				eq(task.owner_id, claim.installation.user_id),
				sql`json_extract(${task_link.ref}, '$.type') = 'pr'`,
				sql`json_extract(${task_link.ref}, '$.url') = ${pr_url}`,
				notExists(
					db
						.select({ one: task_issue.task_id })
						.from(task_issue)
						.where(and(eq(task_issue.task_id, task.id), isNull(task_issue.detached_at))),
				),
			),
		);

	const engine = new SqlCompletionEngine(db);
	const completed_ids: string[] = [];
	for (const row of link_rows) {
		if (row.deleted || row.progress === "COMPLETED" || row.project_id === null) continue;
		const project_rows = await db.select().from(project).where(eq(project.id, row.project_id));
		if (project_rows.length === 0 || !project_rows[0].github_autoclose) continue;
		const complete_result = await engine.complete(row.task_id, "github", row.rev);
		if (complete_result.ok) completed_ids.push(row.task_id);
	}

	return completed_ids.length > 0
		? { status: "completed", task_ids: completed_ids }
		: { status: "ignored", reason: "pr_no_matching_task" };
};

// ---------------------------------------------------------------------------
// release.published → project_release + released-mode completions (AD-13)
// ---------------------------------------------------------------------------

const handle_release = async (db: Database, payload: unknown): Promise<Handled> => {
	const parsed = release_payload.safeParse(payload);
	if (!parsed.success) return ok({ status: "ignored", reason: "unrecognised_release_payload" });
	const { action, installation, repository, release } = parsed.data;

	if (action !== "published") return ok({ status: "ignored", reason: "release_not_published" });
	if (release.draft === true) return ok({ status: "ignored", reason: "release_draft" });
	// A draft's `published_at` is null; without a timestamp the close-time
	// comparison is undefined, so there is nothing to act on.
	if (release.published_at == null) return ok({ status: "ignored", reason: "release_unpublished" });

	const claim = await claimed_installation(db, installation.id);
	if ("reason" in claim) return ok({ status: "ignored", reason: claim.reason });
	const repo_gate = await mapped_project_gate(db, claim.installation, repository);
	if ("reason" in repo_gate) return ok({ status: "ignored", reason: repo_gate.reason });

	// A store failure here drops the receipt so GitHub's retry re-processes;
	// a retry after a successful upsert is the idempotent `(repo_id, tag)`
	// no-op and the guarded completion sweep re-reads fresh revs.
	const recorded = await record_release(db, claim.installation, repo_gate.project, {
		repo_id: repository.id,
		tag: release.tag_name,
		name: release.name ?? null,
		published_at: release.published_at,
		prerelease: release.prerelease,
		target_commitish: release.target_commitish ?? null,
	});
	if (!recorded.ok) return release_failure(recorded.error);

	return recorded.value.completed_task_ids.length > 0
		? ok({ status: "completed", task_ids: recorded.value.completed_task_ids })
		: ok({
				status: "applied",
				detail: release.prerelease ? "release.published.prerelease" : "release.published",
			});
};
