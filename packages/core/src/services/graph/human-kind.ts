import { HUMAN_ONLY_KINDS } from "@devpad/schema";
import { ok, type Result } from "@f0rbit/corpus";
import { errors, type ApprovalChannelError } from "../errors.js";

export const is_human_only_kind = (kind: string | null | undefined): boolean =>
	kind != null && HUMAN_ONLY_KINDS.some((k) => k === kind);

/**
 * H1 hotfix — a kind change into or out of a HUMAN_ONLY_KINDS value is a
 * human decision (AD-12/A4.3): only the user channel may make it. This runs
 * at the field-write chokepoints (upsertTask, apply update) BEFORE any
 * write, because `upsertTask` writes `kind` before its fresh-complete path
 * delegates to SqlCompletionEngine, whose human-only guard reads the row's
 * POST-write kind — one api-channel request could otherwise rewrite the
 * kind and complete the task in the same call.
 *
 * Creates are exempt on purpose: file_upstream seeds `kind:"human"`
 * blockers on the api channel. Only an UPDATE of an existing row is
 * restricted, and only when the kind actually differs.
 */
export const check_human_kind_change = (
	task_id: string,
	previous_kind: string | null,
	next_kind: string | undefined,
	auth_channel: "user" | "api",
): Result<null, ApprovalChannelError> => {
	if (auth_channel === "user" || next_kind === undefined || next_kind === previous_kind) return ok(null);
	if (!is_human_only_kind(previous_kind) && !is_human_only_kind(next_kind)) return ok(null);
	return errors.approvalChannel(
		task_id,
		`Task ${task_id}: changing kind ${previous_kind ?? "task"} -> ${next_kind} crosses a human-only kind (approval, human) and is only allowed on the user channel`,
	);
};
