/**
 * @module core/services/hooks/actions/operator
 *
 * The pipeline and vault actions use devpad's own credentials, so they run
 * only for hooks on an operator's project.
 */

import { project } from "@devpad/schema/database/schema";
import type { Database } from "@devpad/schema/database/types";
import { eq } from "drizzle-orm";
import { is_operator, type Operators } from "../../pipelines/operators.js";
import type { ActionExecutor, ActionResult } from "../dispatch.js";

export const operator_only = (db: Database, operators: Operators, executor: ActionExecutor): ActionExecutor => ({
	async execute(input): Promise<ActionResult> {
		const rows = await db
			.select({ owner_id: project.owner_id })
			.from(project)
			.where(eq(project.id, input.hook.project_id));
		if (!is_operator(operators, rows.at(0)?.owner_id))
			return { ok: false, transient: false, message: "operator_required" };
		return executor.execute(input);
	},
});
