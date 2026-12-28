/** The CI and approval flows the operator's repositories run against the orchestrator. */

import { is_operator_session } from "@devpad/core/services/pipelines";
import { pipeline_run } from "@devpad/schema/database/schema";
import { ok } from "@f0rbit/corpus";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { introspect_session } from "../../src/session-introspect";
import { post_json, seed_package, TEST_OPERATORS, test_human_headers } from "./helpers";
import { bearer, setup } from "./operator-harness";

describe("the operator's CI keeps working", () => {
	test("a check:read session from the operator's policy introspects as live", async () => {
		const h = await setup();
		await seed_package(h.db, "user_test", {
			id: "devpad",
			name: "devpad",
			repo_url: "https://github.com/me/devpad",
		});
		await h.trust("user_test", "me");
		const session = await post_json<{ session_token: string }>(h.app, "/auth/github-oidc", {
			jwt: "me/devpad",
			package_id: "devpad",
			requested_scope: ["check:read"],
		});
		const claims = h.sessions.get(session.body.value?.session_token ?? "");
		expect(claims).toBeDefined();
		if (claims === undefined) return;
		const res = await introspect_session({ verify: async () => ok(claims) }, "token", (c) =>
			is_operator_session(h.db, TEST_OPERATORS, { trust_policy_id: c.trust_policy_id, subject: c.oidc.sub }),
		);
		expect(res.active).toBe(true);
	});

	test("external deploy: exchange, start, staging event, approve, dispatch, verify, finish", async () => {
		const h = await setup();
		for (const name of ["chamber", "groundwork", "devpad"]) {
			await seed_package(h.db, "user_test", {
				id: name,
				name,
				repo_url: `https://github.com/me/${name}`,
				deploy_mode: "external",
				external_target: {
					repo: `me/${name}`,
					workflow: "deploy.yml",
					ref: "main",
					gate: { type: "manual" },
					timeout_ms: 600_000,
				},
			});
		}
		await h.trust("user_test", "me");

		for (const name of ["chamber", "groundwork", "devpad"]) {
			const session = await h.exchange(`me/${name}`, name);
			expect(session.status).toBe(200);
			const auth = bearer(session.body.value?.session_token ?? "");
			const sha = "a".repeat(40);
			const run = await post_json<{ run_id: string }>(h.app, "/runs", { package_id: name, commit_sha: sha }, auth);
			expect(run.status).toBe(200);
			const run_id = run.body.value?.run_id ?? "";
			const event = (stage_name: string) => ({
				stage_name,
				kind: "deploy_completed",
				payload: { sha },
				idempotency_key: crypto.randomUUID(),
			});
			expect((await post_json(h.app, `/runs/${run_id}/events`, event("staging"), auth)).status).toBe(201);
			const decision = { stage_name: "production", decision: "approved" };
			const approved = await post_json(h.app, `/runs/${run_id}/approve`, decision, test_human_headers("user_test"));
			expect(approved.status).toBe(200);
			const ledger = await h.app.fetch(new Request(`http://run.local/runs/${run_id}/dispatches`, { headers: auth }));
			expect(await ledger.text()).toContain('"status":"dispatched"');
			expect((await post_json(h.app, `/runs/${run_id}/events`, event("production"), auth)).status).toBe(201);
			const rows = await h.db.select().from(pipeline_run).where(eq(pipeline_run.id, run_id));
			expect(rows[0]?.status).toBe("completed");
		}
		expect(h.dispatcher.dispatched.length).toBe(3);
	});
});
