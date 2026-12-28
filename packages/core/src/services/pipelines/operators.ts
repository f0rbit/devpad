/**
 * @module core/services/pipelines/operators
 *
 * The orchestrator deploys with one Cloudflare account's token, so only that
 * account's operators may use it. The list is configuration
 * (`PIPELINES_OPERATOR_IDS`, comma-separated devpad user ids) read by both
 * the main Worker and the orchestrator. Unset or empty means nobody is an
 * operator: every check fails closed.
 */

import { pipeline_oidc_trust, pipeline_package } from "@devpad/schema/database/schema";
import type { Database } from "@devpad/schema/database/types";
import { err, ok, type Result } from "@f0rbit/corpus";
import { eq } from "drizzle-orm";
import type { ServiceError } from "../errors.js";

export type Operators = ReadonlySet<string>;

export const parse_operator_ids = (raw: string | null | undefined): Operators =>
	new Set(
		(raw ?? "")
			.split(",")
			.map((id) => id.trim())
			.filter((id) => id !== ""),
	);

export const is_operator = (operators: Operators, user_id: string | null | undefined): boolean =>
	typeof user_id === "string" && operators.has(user_id);

const operator_required = (what: string): ServiceError => ({
	kind: "forbidden",
	message: `operator_required: ${what}`,
});

/** `ok` only when the package exists and an operator owns it. */
export const require_operator_package = async (
	db: Database,
	operators: Operators,
	package_id: string,
): Promise<Result<void, ServiceError>> => {
	try {
		const rows = await db
			.select({ owner_id: pipeline_package.owner_id })
			.from(pipeline_package)
			.where(eq(pipeline_package.id, package_id));
		if (!is_operator(operators, rows.at(0)?.owner_id))
			return err(operator_required(`package ${package_id} is not owned by an operator`));
		return ok(undefined);
	} catch (e) {
		return err({ kind: "db_error", message: `failed to load pipeline_package: ${String(e)}` });
	}
};

/** The admin-minted `POST /auth/check-session` identity, which has no trust-policy row. */
export const CHECK_SESSION_POLICY_ID = "operator-check-session";
export const CHECK_SESSION_SUBJECT = "operator:check-session";

/**
 * A session is only as trusted as the policy that minted it. Checked on every
 * use, so a session outlives neither its policy owner's operator status nor
 * the introduction of this rule.
 */
export const is_operator_session = async (
	db: Database,
	operators: Operators,
	session: { trust_policy_id: string; subject: string },
): Promise<boolean> => {
	// GitHub subjects start with `repo:`, so an exchanged session can't claim this one.
	if (session.subject === CHECK_SESSION_SUBJECT) return session.trust_policy_id === CHECK_SESSION_POLICY_ID;
	const rows = await db
		.select({ owner_id: pipeline_oidc_trust.owner_id })
		.from(pipeline_oidc_trust)
		.where(eq(pipeline_oidc_trust.id, session.trust_policy_id));
	return is_operator(operators, rows.at(0)?.owner_id);
};
