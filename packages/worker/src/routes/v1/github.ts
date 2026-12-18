import { hooks } from "@devpad/core/services";
import { http_github_app_provider } from "@devpad/core/services/github/app-provider";
import { MIRROR_CREATE_CAP_DEFAULT } from "@devpad/core/services/github/mirror";
import { Hono } from "hono";
import type { AppContext } from "../../bindings.js";

const app = new Hono<AppContext>();

/**
 * devpad-inbox (task 1.6, AD-20) — the ONE public GitHub App webhook.
 * Unauthenticated by design (GitHub can't send devpad session/API-key
 * auth) — the HMAC signature IS the auth, verified before any DB read.
 * Degrades to a clean 501 when the App isn't configured.
 * `github_app_provider` is injected by tests (`ApiOptions`); the real
 * runtime builds the HTTP implementation from `config.github_app`.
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

	const provider = c.get("github_app_provider") ?? http_github_app_provider({ credentials: github_app });
	const result = await hooks.process_github_webhook(
		c.get("db"),
		provider,
		{ delivery_guid, event_type, raw_body },
		// AD-26 — the per-repo hourly create cap; 6.6 wires the env var.
		{ create_cap: github_app.mirror_create_cap_per_repo_hour ?? MIRROR_CREATE_CAP_DEFAULT },
	);
	if (!result.ok) return c.json({ error: result.error.kind }, 500);

	switch (result.value.status) {
		case "duplicate":
			return c.json({ status: "duplicate" });
		case "ignored":
			return c.json({ status: "ignored", reason: result.value.reason }, 202);
		case "completed":
			return c.json({ status: "completed", completed: result.value.task_ids });
		case "applied":
			return c.json({ status: "applied", detail: result.value.detail });
	}
});

export default app;
