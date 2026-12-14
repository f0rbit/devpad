import type { TaskIssue } from "@devpad/schema";
import { task_issue } from "@devpad/schema/database/schema";
import type { Database } from "@devpad/schema/database/types";
import { ok, type Result } from "@f0rbit/corpus";
import { and, eq, isNull } from "drizzle-orm";
import { errors, type GithubOwnedError } from "../errors.js";

/**
 * devpad-inbox (task 1.4, AD-6) — per-field ownership at the write
 * chokepoints. An ACTIVE mirror is a `task_issue` row with
 * `detached_at IS NULL` (AD-10: uninstall/repo-removal detaches, never
 * deletes, and detachment unlocks the fields). While a mirror is active,
 * GitHub owns the task's title/description and its COMPLETED transition —
 * the sync (`writer:"github"`) is the only writer allowed past the guard,
 * and `force` does NOT override it (unlike `protected`).
 */

export const GITHUB_OWNED_TASK_FIELDS = ["title", "description"] as const;
export type GithubOwnedTaskField = (typeof GITHUB_OWNED_TASK_FIELDS)[number];

/**
 * A writer of task fields. Routes can only produce the two auth channels
 * (`service_channel` narrows to `"user" | "api"`), so `"github"` — the
 * mirror writer — is unreachable from HTTP at compile time.
 */
export type TaskWriter = "user" | "api" | "github";

/** The COMPLETED transition is also github-owned (AD-6/AD-7); named so a client can tell the two cases apart. */
export const GITHUB_OWNED_COMPLETION_FIELD = "completed";

export const owned_field_violations = (
	is_active_mirror: boolean,
	changed_fields: readonly string[],
	writer: TaskWriter,
): GithubOwnedTaskField[] => {
	if (!is_active_mirror || writer === "github") return [];
	return GITHUB_OWNED_TASK_FIELDS.filter((field) => changed_fields.includes(field));
};

/** The one active mirror row for a task, or null when the task is not mirrored (or is detached). */
export const active_mirror_for = async (db: Database, task_id: string): Promise<TaskIssue | null> => {
	const rows = await db
		.select()
		.from(task_issue)
		.where(and(eq(task_issue.task_id, task_id), isNull(task_issue.detached_at)));
	return rows.length === 1 ? rows[0] : null;
};

/** The user-facing 409 guidance (AD-7): fix it on GitHub, not in devpad. */
export const github_owned_message = (mirror: Pick<TaskIssue, "repo" | "number">): string =>
	`close ${mirror.repo}#${String(mirror.number)} on GitHub, or merge a PR containing 'Fixes #${String(mirror.number)}'`;

const github_owned_violation = (mirror: TaskIssue, fields: readonly string[]): Result<never, GithubOwnedError> =>
	errors.githubOwned(
		[...fields],
		mirror.url,
		`Task ${mirror.task_id} mirrors ${mirror.repo}#${String(mirror.number)} — ${github_owned_message(mirror)}`,
	);

/**
 * The `upsertTask` / apply-update chokepoint: rejects a field write by a
 * non-github writer when any GITHUB_OWNED_TASK_FIELD is among
 * `changed_fields` and the task has an active mirror. Callers compute
 * `changed_fields` from their own input (present-and-not-undefined keys).
 */
export const check_owned_fields = async (
	db: Database,
	task_id: string,
	changed_fields: readonly string[],
	writer: TaskWriter,
): Promise<Result<null, GithubOwnedError>> => {
	if (writer === "github" || changed_fields.length === 0) return ok(null);
	const mirror = await active_mirror_for(db, task_id);
	if (!mirror) return ok(null);
	const fields = owned_field_violations(true, changed_fields, writer);
	if (fields.length === 0) return ok(null);
	return github_owned_violation(mirror, fields);
};

/**
 * The completion chokepoint's diagnostic (read-only follow-up after the
 * guarded UPDATE's 0-row result — the guard itself lives IN the SQL, per
 * the graph invariant rule). Call it only for a caller-initiated
 * completion (`actor` is never "policy" here).
 */
export const check_owned_completion = async (
	db: Database,
	task_id: string,
	actor: TaskWriter,
): Promise<Result<null, GithubOwnedError>> => {
	if (actor === "github") return ok(null);
	const mirror = await active_mirror_for(db, task_id);
	if (!mirror) return ok(null);
	return github_owned_violation(mirror, [GITHUB_OWNED_COMPLETION_FIELD]);
};
