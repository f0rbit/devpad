import { describe, expect, it } from "bun:test";
import { blocked_host, guard_fetch, network_guard_enabled } from "../shared/network-guard";

const BLOCKED_MESSAGE = "network_guard: blocked outbound request to pulse.devpad.tools — tests must be hermetic";

const rejection_of = async (call: () => Promise<unknown>): Promise<string> => {
	const outcome = await call().then(
		() => "resolved",
		(error: unknown) => (error instanceof Error ? error.message : String(error)),
	);
	return outcome;
};

const never_called = async (): Promise<Response> => {
	throw new Error("the wrapped fetch must not be reached");
};

describe("network guard", () => {
	describe("blocked_host", () => {
		it("names the host of a request to a real host", () => {
			const cases: Array<[string, string]> = [
				["https://pulse.devpad.tools/e", "pulse.devpad.tools"],
				["https://devpad.tools/api/v1", "devpad.tools"],
				["https://staging.devpad.tools/", "staging.devpad.tools"],
				["https://devpad-pipelines.dev-818.workers.dev/runs", "devpad-pipelines.dev-818.workers.dev"],
				["https://api.github.com/repos", "api.github.com"],
				["https://api.cloudflare.com/client/v4", "api.cloudflare.com"],
				["https://raw.githubusercontent.com/f0rbit/devpad/main/README.md", "raw.githubusercontent.com"],
				["http://run.local/state", "run.local"],
				// a trailing root dot must not slip a real host past the check
				["https://pulse.devpad.tools./e", "pulse.devpad.tools."],
			];
			for (const [url, host] of cases) expect(blocked_host(url)).toBe(host);
		});

		it("allows loopback hosts", () => {
			const urls = [
				"http://localhost:3001/api/v1",
				"http://LOCALHOST:3001/health",
				"http://test.localhost/api/v1",
				"http://127.0.0.1:3793/runs",
				"http://[::1]:3000/",
				"http://localhost./health",
			];
			for (const url of urls) expect(blocked_host(url)).toBeNull();
		});

		it("allows the reserved .invalid and .test TLDs", () => {
			const urls = [
				"https://pulse.test.invalid/e",
				"https://pipelines.test.invalid/runs",
				"https://pulse.test/summary",
				"https://invalid/",
				"https://test/",
			];
			for (const url of urls) expect(blocked_host(url)).toBeNull();
		});

		it("allows URLs that cannot reach the network", () => {
			expect(blocked_host("data:text/plain,hello")).toBeNull();
			expect(blocked_host("blob:http://localhost:3001/7c9d")).toBeNull();
		});
	});

	describe("guard_fetch", () => {
		it("rejects a request to a real host without calling the wrapped fetch", async () => {
			const message = await rejection_of(() =>
				guard_fetch(never_called)("https://pulse.devpad.tools/e", { method: "POST" }),
			);
			expect(message).toBe(BLOCKED_MESSAGE);
		});

		it("inspects URL and Request inputs, not only strings", async () => {
			const guarded = guard_fetch(never_called);
			const url_message = await rejection_of(() => guarded(new URL("https://api.github.com/repos")));
			expect(url_message).toContain("network_guard: blocked outbound request to api.github.com");
			const request_message = await rejection_of(() => guarded(new Request("https://api.cloudflare.com/client/v4")));
			expect(request_message).toContain("network_guard: blocked outbound request to api.cloudflare.com");
		});

		it("passes loopback and reserved-TLD requests through untouched", async () => {
			const seen: Array<[string | URL | Request, RequestInit | undefined]> = [];
			const inner = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
				seen.push([input, init]);
				return new Response("ok");
			};
			const init: RequestInit = { method: "POST", body: "{}" };

			const response = await guard_fetch(inner)("http://localhost:3001/api/v1/tasks", init);

			expect(await response.text()).toBe("ok");
			expect(seen).toEqual([["http://localhost:3001/api/v1/tasks", init]]);
		});

		it.skipIf(!network_guard_enabled())("lets requests through under DEVPAD_TEST_ALLOW_NETWORK=1", async () => {
			const previous = process.env.DEVPAD_TEST_ALLOW_NETWORK;
			process.env.DEVPAD_TEST_ALLOW_NETWORK = "1";
			try {
				const response = await guard_fetch(async () => new Response("ok"))("https://pulse.devpad.tools/e");
				expect(response.status).toBe(200);
			} finally {
				if (previous === undefined) delete process.env.DEVPAD_TEST_ALLOW_NETWORK;
				else process.env.DEVPAD_TEST_ALLOW_NETWORK = previous;
			}
		});
	});

	it.skipIf(!network_guard_enabled())("guards the global fetch of the test process", async () => {
		// 0.0.0.0 is not in the allowlist, yet only ever connects back to this
		// machine: should the guard ever be missing, the probe still stays local.
		const message = await rejection_of(() => fetch("http://0.0.0.0:9/network-guard-probe"));
		expect(message).toBe("network_guard: blocked outbound request to 0.0.0.0 — tests must be hermetic");
	});
});
