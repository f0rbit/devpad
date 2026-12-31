import { pipelines } from "@devpad/core/services";
import { digest, dismiss, inbox, type InboxOptions } from "@devpad/core/services/inbox";
import { inbox_dismiss_request, inbox_dismissed_wire, inbox_digest_wire, inbox_list_wire } from "@devpad/schema/inbox";
import { zValidator } from "@hono/zod-validator";
import { Hono, type Context } from "hono";
import type { AppContext } from "../../bindings.js";
import { requireAuth } from "../../middleware/auth.js";
import {
	filter_to_scope,
	is_project_scope_denied,
	project_scope_of,
	require_key_scope,
} from "../../middleware/scope-guard.js";

/**
 * devpad-inbox (task 3.1, AD-11) — the personal inbox: `GET /inbox?cursor=`,
 * `POST /inbox/dismiss {key}` and `GET /inbox/digest`. Owner-scoped
 * (`requireAuth`): sessions and API keys both work, because the machine
 * daemon polls with an API key — which per AD-24 (task 6.4) must be scoped
 * `devpad` or `all` (narrow-scoped keys are 403 `insufficient_scope`).
 * Project-scoped keys still see only their own project's items — null-
 * project items (needs-you tasks made under /todo, unmapped repos) are out
 * of every non-null scope and drop out too.
 *
 * The check principal NEVER reaches these: the reads are personal (a CI
 * principal has no inbox), so they are deliberately NOT in the
 * `checkPrincipalMiddleware` allowlist (denied 403 by default), and the
 * middleware denies the POST before routing anyway.
 */

const app = new Hono<AppContext>();

const INBOX_KEY_SCOPES = ["devpad", "all"] as const;

/** Parses the `cursor` query param — absent/null is "no cursor" (reset). */
const cursor_of = (raw: string | undefined): number | null | "invalid" => {
	if (raw === undefined || raw === "") return null;
	const parsed = Number(raw);
	if (!Number.isInteger(parsed) || parsed < 0) return "invalid";
	return parsed;
};

/** `?include=reviews` is the opt-in: older clients parse the response strictly and never send it. */
const options_of = (c: Context<AppContext>): InboxOptions =>
	c.req.query("include") === "reviews"
		? { review_operators: pipelines.parse_operator_ids(c.get("config").pipelines_operator_ids) }
		: {};

app.get("/", requireAuth, require_key_scope(INBOX_KEY_SCOPES), async (c) => {
	const auth_user = c.get("user");
	if (!auth_user) return c.json({ error: "Unauthorized" }, 401);

	const cursor = cursor_of(c.req.query("cursor"));
	if (cursor === "invalid")
		return c.json({ error: "bad_request", message: "cursor must be a non-negative integer" }, 400);

	const result = await inbox(c.get("db"), auth_user.id, cursor, options_of(c));
	if (!result.ok) return c.json({ error: result.error.kind, message: result.error.message }, 500);

	// The route parses its own body through the wire schema — a core/wire
	// drift is a loud 500, never a silently-wrong body for the daemon.
	const parsed = inbox_list_wire.safeParse(result.value);
	if (!parsed.success) return c.json({ error: "inbox_contract_violation" }, 500);
	const scope = project_scope_of(c);
	return c.json({
		items: filter_to_scope(scope, parsed.data.items, (item) => item.project?.id ?? null),
		cursor: parsed.data.cursor,
		reset: parsed.data.reset,
		...(parsed.data.reviews === undefined
			? {}
			: { reviews: filter_to_scope(scope, parsed.data.reviews, (item) => item.project?.id ?? null) }),
	});
});

app.post(
	"/dismiss",
	requireAuth,
	require_key_scope(INBOX_KEY_SCOPES),
	zValidator("json", inbox_dismiss_request),
	async (c) => {
		const auth_user = c.get("user");
		if (!auth_user) return c.json({ error: "Unauthorized" }, 401);

		const result = await dismiss(c.get("db"), auth_user.id, c.req.valid("json").key);
		if (!result.ok) return c.json({ error: result.error.kind, message: result.error.message }, 500);
		return c.json(inbox_dismissed_wire.parse(result.value), 200);
	},
);

app.get("/digest", requireAuth, require_key_scope(INBOX_KEY_SCOPES), async (c) => {
	const auth_user = c.get("user");
	if (!auth_user) return c.json({ error: "Unauthorized" }, 401);

	const result = await digest(c.get("db"), auth_user.id, options_of(c));
	if (!result.ok) return c.json({ error: result.error.kind, message: result.error.message }, 500);

	const parsed = inbox_digest_wire.safeParse(result.value);
	if (!parsed.success) return c.json({ error: "inbox_contract_violation" }, 500);
	const scope = project_scope_of(c);
	return c.json({
		unblocked: filter_to_scope(scope, parsed.data.unblocked, (item) => item.project?.id ?? null),
		needs_you: filter_to_scope(scope, parsed.data.needs_you, (item) => item.project?.id ?? null),
		unreleased: filter_to_scope(scope, parsed.data.unreleased, (entry) => entry.project?.id ?? null),
		stale: filter_to_scope(scope, parsed.data.stale, (entry) => entry.project?.id ?? null),
		unmapped_repos: is_project_scope_denied(scope, null) ? [] : parsed.data.unmapped_repos,
		...(parsed.data.reviews === undefined
			? {}
			: { reviews: filter_to_scope(scope, parsed.data.reviews, (item) => item.project?.id ?? null) }),
	});
});

export default app;
