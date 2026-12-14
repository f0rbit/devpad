import { beforeAll, describe, expect, test } from "bun:test";
import { z } from "zod";
import { setupIntegration } from "../shared/base-integration-test";
import { TestDataFactory } from "./factories";
import { TEST_BASE_URL } from "./setup";

const webhook_response = z.object({ status: z.string(), completed: z.array(z.string()).optional() });
async function parseWebhookResponse(response: Response) {
	return webhook_response.parse(await response.json());
}

// Matches `dev.ts`'s stable dev-only fallback for GITHUB_APP_WEBHOOK_SECRET —
// deterministic regardless of which integration test file happens to
// trigger the shared server's one-time startup first (bun runs test files
// sequentially, not "load all, then run all", so per-file env mutation
// isn't reliable here).
const WEBHOOK_SECRET = process.env.GITHUB_APP_WEBHOOK_SECRET ?? "dev-github-webhook-secret";

const t = setupIntegration();

async function signBody(body: string): Promise<string> {
	const key = await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(WEBHOOK_SECRET),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
	const hex = Array.from(new Uint8Array(signature), (b) => b.toString(16).padStart(2, "0")).join("");
	return `sha256=${hex}`;
}

async function postWebhook(
	body: string,
	options: { signature?: string; delivery_guid?: string; event_type?: string } = {},
) {
	const signature = options.signature ?? (await signBody(body));
	const headers: Record<string, string> = {
		"content-type": "application/json",
		"x-hub-signature-256": signature,
		"x-github-delivery": options.delivery_guid ?? crypto.randomUUID(),
		"x-github-event": options.event_type ?? "pull_request",
	};
	return fetch(`${TEST_BASE_URL}/github/webhook`, { method: "POST", headers, body });
}

function mergedPrPayload(html_url: string) {
	return JSON.stringify({ action: "closed", pull_request: { html_url, merged: true } });
}

describe("GitHub App inbound webhook (task A3.6)", () => {
	beforeAll(async () => {
		const created = await t.client.projects.create(TestDataFactory.createRealisticProject());
		if (!created.ok) throw new Error(`Failed to create project: ${created.error.message}`);
		t.cleanup.registerProject(created.value);
	});

	test("a bad signature is rejected with 401 before any DB read", async () => {
		const body = mergedPrPayload("https://github.com/acme/widgets/pull/1");
		const response = await postWebhook(body, { signature: "sha256=deadbeef" });
		expect(response.status).toBe(401);
	});

	test("a duplicate delivery (same GUID + body) is a no-op the second time", async () => {
		const delivery_guid = crypto.randomUUID();
		const body = mergedPrPayload("https://github.com/acme/widgets/pull/2");

		const first = await postWebhook(body, { delivery_guid });
		expect(first.status).toBe(202);
		const first_json = await parseWebhookResponse(first);
		expect(first_json.status).not.toBe("duplicate");

		const second = await postWebhook(body, { delivery_guid });
		expect(second.status).toBe(200);
		const second_json = await parseWebhookResponse(second);
		expect(second_json.status).toBe("duplicate");
	});

	test("an unlinked merged PR is ignored (no installation on the payload)", async () => {
		const body = mergedPrPayload("https://github.com/acme/widgets/pull/999999");
		const response = await postWebhook(body);
		expect(response.status).toBe(202);
		const json = await parseWebhookResponse(response);
		expect(json.status).toBe("ignored");
	});

	// The merged-PR autoclose handler moved onto the App webhook and became
	// TENANT-SCOPED in devpad-inbox task 1.6 (AD-20) — its coverage lives in
	// `github-mirror.test.ts` (two-tenant isolation, unclaimed/suspended
	// gates, lifecycle).
});
