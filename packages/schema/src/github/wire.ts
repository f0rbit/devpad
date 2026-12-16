/**
 * @module schema/github/wire
 *
 * Zod source of truth for the devpad-inbox GitHub App management surface
 * (AD-19) — the shapes `GET /github/app`, `GET /github/installations`,
 * `GET /github/installations/:id/repos`, `POST /github/repos/:repo_id/sync`
 * and `DELETE /github/installations/:id` answer with. Consumed by the
 * worker routes (they build responses to these shapes) and the ApiClient
 * (`client.github.*` Zod-parses with the same schemas — a contract-violating
 * body is an ApiResult error, never a typed lie).
 */

import { z } from "zod";
import { GITHUB_ACCOUNT_TYPES, GITHUB_REPOSITORY_SELECTIONS } from "../database/schema.js";

/* ─── Connect (`GET /github/app`) ────────────────────────────────── */

export const github_app_connect_wire = z.discriminatedUnion("configured", [
	z.object({ configured: z.literal(true), install_url: z.string().min(1) }),
	z.object({ configured: z.literal(false) }),
]);

/* ─── Installations ──────────────────────────────────────────────── */

export const github_installation_wire = z.object({
	installation_id: z.number().int(),
	account_id: z.number(),
	account_login: z.string(),
	account_type: z.enum(GITHUB_ACCOUNT_TYPES),
	repository_selection: z.enum(GITHUB_REPOSITORY_SELECTIONS),
	permissions: z.record(z.string(), z.string()),
	suspended_at: z.string().nullable(),
	claimed_at: z.string().nullable(),
	repo_count: z.number().int(),
	mapped_count: z.number().int(),
	unmapped_count: z.number().int(),
	// devpad inbox (task 1.8) — the GitHub settings page for this
	// installation, built per account_type by the ONE shared helper
	// (`installations.settings_url`); the UI never builds GitHub URLs itself.
	manage_url: z.string().min(1),
});

export const github_installation_list_wire = z.array(github_installation_wire);

export const github_repo_sync_wire = z.object({
	repo_id: z.number().int(),
	repo: z.string(),
	project_id: z.string().nullable(),
	open_count: z.number().int().nullable(),
	mapped: z.boolean(),
	last_reconciled_at: z.string().nullable(),
	removed_at: z.string().nullable(),
});

export const github_repo_sync_list_wire = z.array(github_repo_sync_wire);

/* ─── Forced sync (`POST /github/repos/:repo_id/sync`) ───────────── */

export const github_sync_report_wire = z.object({
	repos_reconciled: z.number().int(),
	issues_upserted: z.number().int(),
	not_modified: z.number().int(),
	backfills_completed: z.number().int(),
	failures: z.number().int(),
	skipped_installations: z.number().int(),
});

/* ─── Disconnect (`DELETE /github/installations/:id`) ────────────── */

export const github_disconnect_wire = z.object({
	unclaimed: z.literal(true),
	detached: z.number().int(),
	uninstall_url: z.string().min(1),
});

export type GithubAppConnect = z.infer<typeof github_app_connect_wire>;
export type GithubInstallationSummary = z.infer<typeof github_installation_wire>;
export type GithubRepoSyncRow = z.infer<typeof github_repo_sync_wire>;
export type GithubSyncReport = z.infer<typeof github_sync_report_wire>;
export type GithubDisconnect = z.infer<typeof github_disconnect_wire>;
