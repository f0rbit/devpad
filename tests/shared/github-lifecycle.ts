/**
 * devpad-inbox (task 6.7, phase 6) — the lifecycle matrix's shared helpers,
 * target-independent: everything here drives the SAME surfaces on the bun
 * (in-process Hono) and workerd (built Worker) targets — the signed webhook
 * endpoint, the claim callback, the shared GitHub App fake state
 * (`tests/shared/github-app-fake.ts`'s backing `InMemoryGitHubAppState`), and
 * `TestDb` for seeding plus the whole-database AD-22 tenant-invariant
 * assertion every lifecycle test ends with.
 *
 * The invariant helper runs ONE SQL statement over the server's own database
 * and reports every row that breaks any of:
 *
 * 1. every ACTIVE `task_issue` (detached_at IS NULL) belongs to a task whose
 *    project is owned by its installation's claimant (`github_installation.
 *    user_id`) — merges "no active mirror points into a project owned by a
 *    different user than the installation's claimant";
 * 2. no active mirror sits under an unclaimed or deleted installation
 *    (claim-scoped writes die with the claim);
 * 3. every mapped `github_repo_sync.project_id` is owned by its
 *    installation's claimant, or is null;
 * 4. at most one active mirror per `(repo_id, number)`.
 */

import { z } from "zod";
import type { Database } from "@devpad/schema/database/types";
import { api_keys, session } from "@devpad/schema/database/schema";
import { sql } from "drizzle-orm";
import {
	type GitHubAppInstallation,
	type GitHubAppRepo,
	type GitHubAppUser,
	type GitHubIssue,
	type InMemoryGitHubAppState,
} from "@devpad/core/services/github/app-provider";
import { sign_install_state } from "@devpad/core/services/github/install-claim";

/** Matches `dev.ts`'s stable dev-only fallback for GITHUB_APP_WEBHOOK_SECRET. */
export const WEBHOOK_SECRET = process.env.GITHUB_APP_WEBHOOK_SECRET ?? "dev-github-webhook-secret";

// ---------------------------------------------------------------------------
// signed webhook posting
// ---------------------------------------------------------------------------

export type RepoRef = { id: number; name: string; full_name: string };

export const repo_ref = (id: number, full_name: string): RepoRef => ({
	id,
	name: full_name.split("/")[1] ?? full_name,
	full_name,
});

const webhook_outcome = z.object({
	status: z.string(),
	reason: z.string().optional(),
	detail: z.string().optional(),
	completed: z.array(z.string()).optional(),
	error: z.string().optional(),
});

export type WebhookOutcomeWire = z.infer<typeof webhook_outcome>;

export type WebhookPost = { response: Response; status: number; outcome: WebhookOutcomeWire };

export const sign_webhook_body = async (body: string): Promise<string> => {
	const key = await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(WEBHOOK_SECRET),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
	const hex = Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, "0")).join("");
	return `sha256=${hex}`;
};

/** Posts one signed webhook exactly as GitHub delivers it. */
export const post_webhook = async (
	base_url: string,
	event_type: string,
	payload: unknown,
	delivery_guid = crypto.randomUUID(),
): Promise<WebhookPost> => {
	const body = typeof payload === "string" ? payload : JSON.stringify(payload);
	const response = await fetch(`${base_url}/github/webhook`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"x-hub-signature-256": await sign_webhook_body(body),
			"x-github-delivery": delivery_guid,
			"x-github-event": event_type,
		},
		body,
	});
	const outcome = webhook_outcome.parse(await response.json());
	return { response, status: response.status, outcome };
};

// ---------------------------------------------------------------------------
// webhook payload builders
// ---------------------------------------------------------------------------

/** Monotonic GitHub ISO timestamps — every payload gets a strictly newer stamp, anchored near NOW so backfill's `since` (= the run's wall clock) never excludes them. */
let time_cursor = 0;
export const next_github_time = (): string => {
	time_cursor += 1;
	return new Date(Date.now() + time_cursor * 60_000).toISOString();
};

export type IssueOverrides = Partial<
	Pick<
		RawIssue,
		"title" | "body" | "state" | "state_reason" | "labels" | "user" | "author_association" | "comments" | "closed_at"
	>
>;

/** GitHub's RAW wire issue — the shape `issues.*` webhook payloads carry. */
export type RawIssue = {
	id: number;
	number: number;
	node_id: string;
	title: string;
	body: string | null;
	state: "open" | "closed";
	state_reason: string | null;
	labels: string[];
	user: { login: string } | null;
	author_association: string;
	comments: number;
	html_url: string;
	updated_at: string;
	closed_at: string | null;
};

export const issue_payload = (repo: RepoRef, number: number, overrides: IssueOverrides = {}): RawIssue => ({
	id: repo.id * 1000 + number,
	number,
	node_id: `I_${String(repo.id)}_${String(number)}`,
	title: `Issue #${String(number)}`,
	body: "reported upstream",
	state: "open",
	state_reason: null,
	labels: [],
	user: { login: "octocat" },
	author_association: "NONE",
	comments: 0,
	html_url: `https://github.test.invalid/${repo.full_name}/issues/${String(number)}`,
	updated_at: next_github_time(),
	closed_at: null,
	...overrides,
});

/** The provider's POST-parse `GitHubIssue` — the shape `state.issues` holds. */
export const state_issue_of = (raw: RawIssue): GitHubIssue => ({
	...raw,
	author_login: raw.user?.login ?? null,
	is_pull_request: false,
});

export const issues_event = (
	action: string,
	installation_id: number,
	repo: RepoRef,
	issue: GitHubIssue,
): Record<string, unknown> => ({
	action,
	installation: { id: installation_id },
	repository: repo,
	issue,
});

export const installation_event = (action: string, installation: GitHubAppInstallation): Record<string, unknown> => ({
	action,
	installation: { ...installation },
});

export const repositories_event = (
	action: "added" | "removed",
	installation_id: number,
	added: RepoRef[],
	removed: RepoRef[],
): Record<string, unknown> => ({
	action,
	installation: { id: installation_id },
	repositories_added: added,
	repositories_removed: removed,
});

export const repository_event = (action: string, installation_id: number, repo: RepoRef): Record<string, unknown> => ({
	action,
	installation: { id: installation_id },
	repository: repo,
});

// ---------------------------------------------------------------------------
// shared fake state seeding (merge-aware — other test files own entries too)
// ---------------------------------------------------------------------------

export const ensure_github_user = (state: InMemoryGitHubAppState, user: GitHubAppUser): void => {
	if (state.users.some((candidate) => candidate.id === user.id)) return;
	state.users.push(user);
};

export type InstallationSeed = {
	installation: GitHubAppInstallation;
	repos: GitHubAppRepo[];
	/** GitHub user ids that must see the installation in `GET /user/installations`. */
	visible_to: number[];
};

export const seed_installation_state = (state: InMemoryGitHubAppState, seed: InstallationSeed): void => {
	state.installations.set(seed.installation.id, seed.installation);
	state.repos.set(seed.installation.id, seed.repos);
	for (const github_id of seed.visible_to) {
		const known = state.installations_by_user.get(github_id) ?? [];
		if (!known.includes(seed.installation.id))
			state.installations_by_user.set(github_id, [...known, seed.installation.id]);
	}
};

export const seed_repo_issues = (
	state: InMemoryGitHubAppState,
	repo_full_name: string,
	issues: GitHubIssue[],
): void => {
	state.issues.set(repo_full_name, issues);
};

export const push_issue = (state: InMemoryGitHubAppState, repo_full_name: string, issue: GitHubIssue): void => {
	const list = state.issues.get(repo_full_name) ?? [];
	state.issues.set(repo_full_name, [...list, issue]);
};

export const rename_github_user = (state: InMemoryGitHubAppState, github_id: number, login: string): void => {
	state.users = state.users.map((user) => (user.id === github_id ? { ...user, login } : user));
};

export const set_org_role = (
	state: InMemoryGitHubAppState,
	org: string,
	github_id: number,
	role: string | null,
): void => {
	const roles = state.org_roles.get(org) ?? new Map<number, string>();
	if (role === null) roles.delete(github_id);
	else roles.set(github_id, role);
	state.org_roles.set(org, roles);
};

// ---------------------------------------------------------------------------
// the install claim, driven exactly as a browser drives it
// ---------------------------------------------------------------------------

export type ClaimRequest = {
	base_url: string;
	/** The state-signing HKDF input the integration harness shares across targets. */
	encryption_key: string;
	session_cookie: string;
	devpad_user_id: string;
	code: string;
	installation_id: number;
};

export type ClaimOutcome = { status: number; path: string; query: URLSearchParams };

export const claim_installation = async (input: ClaimRequest): Promise<ClaimOutcome> => {
	const nonce = crypto.randomUUID();
	const signed = await sign_install_state(input.encryption_key, {
		user_id: input.devpad_user_id,
		nonce,
	});
	if (!signed.ok) throw new Error(`state signing failed: ${signed.error.kind}`);
	const params = new URLSearchParams({
		state: signed.value.state,
		code: input.code,
		installation_id: String(input.installation_id),
		setup_action: "install",
	});
	const response = await fetch(`${input.base_url}/github/app/callback?${params.toString()}`, {
		redirect: "manual",
		headers: { cookie: `${input.session_cookie}; github_install_nonce=${nonce}` },
	});
	const location = response.headers.get("location");
	if (location === null) throw new Error(`claim callback did not redirect (status ${String(response.status)})`);
	const url = new URL(location);
	return { status: response.status, path: url.pathname, query: url.searchParams };
};

// ---------------------------------------------------------------------------
// identity fixtures (sessions + API keys)
// ---------------------------------------------------------------------------

export const session_cookie_for = async (db: Database, user_id: string): Promise<string> => {
	const session_id = crypto.randomUUID();
	await db.insert(session).values({
		id: session_id,
		userId: user_id,
		expiresAt: Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 30,
		access_token: "test-access-token",
	});
	return `auth_session=${session_id}`;
};

export const api_key_for = async (db: Database, user_id: string, scope = "devpad"): Promise<string> => {
	const value = `devpad_${crypto.randomUUID()}`;
	const hash_buffer = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
	const key_hash = Array.from(new Uint8Array(hash_buffer))
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
	await db.insert(api_keys).values({ user_id, key_hash, scope });
	return value;
};

// ---------------------------------------------------------------------------
// the AD-22 whole-database tenant invariant (one SQL statement over TestDb)
// ---------------------------------------------------------------------------

export type TenantInvariantViolation = { violation: string; subject: string; detail: string };

const invariant_sql = sql`
  SELECT 'active_mirror_not_owned_by_claimant' AS violation, ti.task_id AS subject,
         'active mirror ' || ti.task_id || ' (installation ' || ti.installation_id ||
         ') lives in project ' || COALESCE(t.project_id, 'none') || ' owned by ' ||
         COALESCE(p.owner_id, 'none') || '; installation claimant is ' || COALESCE(gi.user_id, 'none') AS detail
  FROM task_issue ti
  LEFT JOIN task t ON t.id = ti.task_id
  LEFT JOIN project p ON p.id = t.project_id
  LEFT JOIN github_installation gi ON gi.installation_id = ti.installation_id
  WHERE ti.detached_at IS NULL
    AND (t.id IS NULL OR p.id IS NULL OR gi.installation_id IS NULL
         OR gi.user_id IS NULL OR p.owner_id IS NULL OR p.owner_id <> gi.user_id)
  UNION ALL
  SELECT 'active_mirror_claim_dead' AS violation, ti.task_id AS subject,
         'active mirror ' || ti.task_id || ' sits under installation ' || ti.installation_id ||
         ' whose claim is unclaimed or deleted' AS detail
  FROM task_issue ti
  JOIN github_installation gi ON gi.installation_id = ti.installation_id
  WHERE ti.detached_at IS NULL AND (gi.user_id IS NULL OR gi.deleted_at IS NOT NULL)
  UNION ALL
  SELECT 'sync_mapping_not_owned_by_claimant' AS violation, CAST(s.repo_id AS TEXT) AS subject,
         'repo_sync ' || s.repo_id || ' maps project ' || s.project_id || ' owned by ' ||
         COALESCE(p.owner_id, 'none') || '; installation ' || s.installation_id ||
         ' claimant is ' || COALESCE(gi.user_id, 'none') AS detail
  FROM github_repo_sync s
  LEFT JOIN project p ON p.id = s.project_id
  LEFT JOIN github_installation gi ON gi.installation_id = s.installation_id
  WHERE s.project_id IS NOT NULL
    AND (gi.installation_id IS NULL OR gi.user_id IS NULL OR p.id IS NULL
         OR p.owner_id IS NULL OR p.owner_id <> gi.user_id)
  UNION ALL
  SELECT 'duplicate_active_mirror' AS violation,
         CAST(d.repo_id AS TEXT) || '#' || CAST(d.number AS TEXT) AS subject,
         CAST(d.cnt AS TEXT) || ' active mirrors share one (repo_id, number)' AS detail
  FROM (
    SELECT repo_id, number, COUNT(*) AS cnt FROM task_issue
    WHERE detached_at IS NULL GROUP BY repo_id, number HAVING COUNT(*) > 1
  ) d
`;

export const tenant_invariant_violations = async (db: Database): Promise<TenantInvariantViolation[]> =>
	db.all<TenantInvariantViolation>(invariant_sql);

/**
 * The assertion every lifecycle test ends with. Throws with one formatted
 * line per violation, so a failure names the exact rows that crossed tenants.
 */
export const expect_tenant_invariants = async (db: Database): Promise<void> => {
	const violations = await tenant_invariant_violations(db);
	if (violations.length === 0) return;
	const lines = violations.map((entry) => `- ${entry.violation} [${entry.subject}] ${entry.detail}`);
	throw new Error(`AD-22 tenant invariants violated:\n${lines.join("\n")}`);
};
