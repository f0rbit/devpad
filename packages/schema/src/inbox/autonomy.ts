/**
 * @module schema/inbox/autonomy
 *
 * devpad-inbox (AD-16/AD-25) — the autonomy ladder resolution. A task's
 * requested autonomy comes from TWO sources: GitHub labels on the mirrored
 * issue (`devpad:queue` / `devpad:auto`) and devpad tags on the task
 * (`inbox:queue` / `inbox:auto`). The devpad tag WINS — it is the
 * human's own intent, set from the side GitHub cannot see. Default is
 * `notify`.
 *
 * AD-25 (task 6.5): resolution is a SERVER decision, computed once in
 * `graph/task-issues.ts` from the mirror's labels plus ONLY the autonomy
 * tags whose `task_tag.added_via = "user"` — an api-channel tag (an agent,
 * a hook, any API key) can never opt a task into `auto`/`queue`, and a
 * user re-saving the task does not re-bless an api-added tag. The CLI's
 * auto gate reads the resolved value verbatim (`issue.autonomy` on task
 * reads, `item.autonomy` on inbox items) and never re-derives it from raw
 * tags — the same "never re-derive server decisions" rule as
 * `trusted_author`. Consumers (the inbox service) still call
 * `resolve_autonomy` with those two server-filtered lists; nothing may
 * call it with raw, unfiltered tag lists.
 */

import type { FileUpstreamAutonomy } from "./wire.js";

export const AUTONOMY_LABELS = {
	queue: "devpad:queue",
	auto: "devpad:auto",
} as const;

export const AUTONOMY_TAGS = {
	queue: "inbox:queue",
	auto: "inbox:auto",
} as const;

const first_of = (values: readonly string[], wanted: readonly string[]): boolean =>
	wanted.some((w) => values.includes(w));

export const resolve_autonomy = (labels: readonly string[], tags: readonly string[]): FileUpstreamAutonomy => {
	if (first_of(tags, [AUTONOMY_TAGS.auto])) return "auto";
	if (first_of(tags, [AUTONOMY_TAGS.queue])) return "queue";
	if (first_of(labels, [AUTONOMY_LABELS.auto])) return "auto";
	if (first_of(labels, [AUTONOMY_LABELS.queue])) return "queue";
	return "notify";
};
