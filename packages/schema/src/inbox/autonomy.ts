/**
 * @module schema/inbox/autonomy
 *
 * devpad-inbox (AD-16) — the autonomy ladder resolution. A task's requested
 * autonomy comes from TWO sources: GitHub labels on the mirrored issue
 * (`devpad:queue` / `devpad:auto`) and devpad tags on the task
 * (`inbox:queue` / `inbox:auto`). The devpad tag WINS — it is the
 * human's own intent, set from the side GitHub cannot see. Default is
 * `notify`.
 *
 * Resolution is deliberately a PURE predicate over plain string lists: the
 * inbox service calls it with the mirror's labels and the task's tags, and
 * the machine daemon (task 4.3) calls it again with the same inputs before
 * ever acting on `auto`.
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
