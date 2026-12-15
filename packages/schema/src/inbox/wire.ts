/**
 * @module schema/inbox/wire
 *
 * Zod source of truth for the file-upstream surface (AD-14): the
 * `POST /issues/file-upstream` request body and its response union.
 * Consumed by the core service (it parses the request at the boundary and
 * builds responses to these shapes), the worker route, and the ApiClient
 * (`client.issues.fileUpstream` Zod-parses with the same schemas — a
 * contract-violating body is an ApiResult error, never a typed lie).
 *
 * The error path is a typed `repo_not_installed` ServiceError
 * (`@devpad/schema`'s errors.ts); `file_upstream_error_wire` is its HTTP
 * envelope for the route/CLI to parse.
 */

import { z } from "zod";
import { TASK_ISSUE_COMPLETE_ON } from "../database/schema.js";
import { github_repo, issue_ref } from "../validation.js";

/* ─── Request ────────────────────────────────────────────────────── */

// What the filed upstream work blocks: a specific task, a whole project, or
// the project mapped to a repo. Exactly one variant is given.
export const file_upstream_consumer = z.union([
	z.object({ task_id: z.string().min(1) }),
	z.object({ project_id: z.string().min(1) }),
	z.object({ repo: github_repo }),
]);
export type FileUpstreamConsumer = z.infer<typeof file_upstream_consumer>;

// AD-16 vocabulary — notify by default; queue/auto opt-in (the tag wins at
// resolve time).
export const FILE_UPSTREAM_AUTONOMY = ["notify", "queue", "auto"] as const;
export type FileUpstreamAutonomy = (typeof FILE_UPSTREAM_AUTONOMY)[number];

export const file_upstream_needs_human = z.object({
	title: z.string().min(1),
	instructions: z.string(),
});
export type FileUpstreamNeedsHuman = z.infer<typeof file_upstream_needs_human>;

export const file_upstream_attach_to = z.object({
	repo: github_repo,
	number: z.number().int().positive(),
});
export type FileUpstreamAttachTo = z.infer<typeof file_upstream_attach_to>;

export const file_upstream_request = z.object({
	target_repo: github_repo,
	title: z.string().min(1),
	body: z.string(),
	consumer: file_upstream_consumer,
	complete_on: z.enum(TASK_ISSUE_COMPLETE_ON).default("closed"),
	autonomy: z.enum(FILE_UPSTREAM_AUTONOMY).optional(),
	needs_human: file_upstream_needs_human.optional(),
	attach_to: file_upstream_attach_to.optional(),
	force_new: z.boolean().optional(),
});
export type FileUpstreamRequest = z.infer<typeof file_upstream_request>;
/** The caller-facing input: `complete_on` still optional (its `.default` applies at parse time). */
export type FileUpstreamRequestInput = z.input<typeof file_upstream_request>;

/* ─── Response union ─────────────────────────────────────────────── */

export const FILE_UPSTREAM_WARNINGS = ["no_releases_seen"] as const;
export type FileUpstreamWarning = (typeof FILE_UPSTREAM_WARNINGS)[number];

const file_upstream_warnings = z.array(z.enum(FILE_UPSTREAM_WARNINGS));

// A devpad task on the wire, trimmed to what a filing caller needs.
export const file_upstream_task_ref = z.object({
	id: z.string().min(1),
	title: z.string().min(1),
});
export type FileUpstreamTaskRef = z.infer<typeof file_upstream_task_ref>;

const issue_fields = {
	issue: issue_ref,
	issue_url: z.string().min(1),
};

// `filed` — a NEW issue was created; the mirror task always exists.
// `attached` — the consumer was linked to an existing issue (`attach_to`);
// the mirror task exists (freshly created or already mirrored).
// `filed_unlinked` — partial failure (AD-14): the issue exists but the
// mirror/link step did not complete; the retry is idempotent, so the mirror
// task may or may not exist yet.
const filed_fields = {
	...issue_fields,
	consumer_task: file_upstream_task_ref.nullable(),
	warnings: file_upstream_warnings,
};

export const file_upstream_filed = z.object({
	kind: z.literal("filed"),
	task: file_upstream_task_ref,
	...filed_fields,
});
export type FileUpstreamFiled = z.infer<typeof file_upstream_filed>;

export const file_upstream_attached = file_upstream_filed.extend({ kind: z.literal("attached") });
export type FileUpstreamAttached = z.infer<typeof file_upstream_attached>;

export const file_upstream_filed_unlinked = z.object({
	kind: z.literal("filed_unlinked"),
	task: file_upstream_task_ref.nullable(),
	...filed_fields,
});
export type FileUpstreamFiledUnlinked = z.infer<typeof file_upstream_filed_unlinked>;

// Dedupes against local open mirrors with zero GitHub calls (AD-14) — a
// duplicate answer creates nothing. `score` is the similarity metric the
// dedupe service computes (0..1).
export const file_upstream_duplicate_candidate = z.object({
	task_id: z.string().min(1),
	title: z.string().min(1),
	issue: issue_ref,
	score: z.number(),
});
export type FileUpstreamDuplicateCandidate = z.infer<typeof file_upstream_duplicate_candidate>;

export const file_upstream_duplicates = z.object({
	kind: z.literal("duplicates"),
	candidates: z.array(file_upstream_duplicate_candidate).min(1),
});
export type FileUpstreamDuplicates = z.infer<typeof file_upstream_duplicates>;

export const file_upstream_response = z.discriminatedUnion("kind", [
	file_upstream_filed,
	file_upstream_attached,
	file_upstream_duplicates,
	file_upstream_filed_unlinked,
]);
export type FileUpstreamResponse = z.infer<typeof file_upstream_response>;

/* ─── Error envelope (`repo_not_installed`) ──────────────────────── */

// The typed error lives in `@devpad/schema`'s errors.ts
// (`RepoNotInstalledError`); this is its HTTP envelope, shared by the route
// and the CLI (which exits 3 and prints the install URL).
export const file_upstream_error_wire = z.object({
	error: z.literal("repo_not_installed"),
	message: z.string().optional(),
	repo: github_repo,
	install_url: z.string().min(1),
});
export type FileUpstreamError = z.infer<typeof file_upstream_error_wire>;
