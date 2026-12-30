/**
 * Message for a refused approve/deny. The API-key channel can never make
 * these calls, so point at the web UI instead of asking for an identity.
 */
export const approval_error_message = (error: { code?: string; message: string }): string =>
	error.code === "human_approval_required"
		? "approvals must be made from the devpad web UI while signed in (project > pipeline > grants: " +
			"https://devpad.tools/project/<project>/pipeline?tab=grants) - the CLI/API-key channel cannot approve"
		: error.message;
