import { hooks } from "@devpad/core/services";
import { Hono } from "hono";
import type { AppContext } from "../../bindings.js";

const app = new Hono<AppContext>();

/**
 * v2.4 (task A3.6) — GitHub App inbound webhook. Unauthenticated by
 * design (GitHub can't send devpad session/API-key auth) — the HMAC
 * signature IS the auth. Verified before any DB read, per the phase's
 * adversary checklist. Degrades to a clean 501 when the App isn't
 * configured (AD-20: `GITHUB_APP_WEBHOOK_SECRET`, one secret, one
 * endpoint). Task 1.6 rewrites this route onto the App's event routing.
 */
app.post("/webhook", async (c) => {
	const github_app = c.get("config").github_app;
	// The AD-2 setting union is `GitHubAppConfig | { kind: "not_configured" }`;
	// only the not_configured member carries `kind`, so `in` is the narrowing.
	if ("kind" in github_app) {
		return c.json({ error: "github_app_not_configured" }, 501);
	}

	const raw_body = await c.req.text();
	const signature_header = c.req.header("x-hub-signature-256") ?? null;
	const verified = await hooks.verify_github_signature(github_app.webhook_secret, raw_body, signature_header);
	if (!verified) return c.json({ error: "Invalid signature" }, 401);

	const delivery_guid = c.req.header("x-github-delivery");
	const event_type = c.req.header("x-github-event");
	if (!delivery_guid || !event_type) return c.json({ error: "Missing delivery headers" }, 400);

	const db = c.get("db");
	const result = await hooks.process_github_webhook(db, { delivery_guid, event_type, raw_body });
	if (!result.ok) return c.json({ error: result.error.kind }, 500);

	return c.json({ status: result.value.status, completed: result.value.task_ids });
});

export default app;
