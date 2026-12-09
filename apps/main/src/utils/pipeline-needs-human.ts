import type { ApiClient } from "@devpad/api";
import { RUN_NEEDS_HUMAN_STATUSES } from "@devpad/core/ui";

/**
 * Runs of one package that need a human (the warning-tone run statuses from
 * core's `RUN_NEEDS_HUMAN`). The single source for the pipeline tab badge and
 * the project card's "N awaiting" count, so the two can never disagree.
 * A failed read counts as zero: the badge is best-effort.
 */
export const needs_human_count = async (client: ApiClient, package_id: string): Promise<number> => {
	const results = await Promise.all(
		RUN_NEEDS_HUMAN_STATUSES.map((status) => client.pipelines.list({ package_id, status })),
	);
	return results.reduce((sum, r) => sum + (r.ok ? r.value.length : 0), 0);
};
