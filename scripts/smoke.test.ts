/**
 * Tests for the smoke probes (phase 3, task 3.7). Fetch is injected.
 */
import { describe, expect, test } from "bun:test";
import { run_smoke, type FetchFn } from "./smoke";

const html_response = (status: number, body: string): Response =>
	new Response(body, { status, headers: { "content-type": "text/html" } });

const rejecting_fetch: FetchFn = () => Promise.reject(new Error("ECONNREFUSED"));

const json_response = (status: number, body: unknown): Response =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const healthy = { status: "ok", timestamp: "2026-12-05T00:00:00.000Z", config_ok: true, missing: [] };

const routing_fetch = (routes: (url: string) => Response | undefined): FetchFn => {
	const do_fetch: FetchFn = (input) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		const response = routes(url);
		if (response !== undefined) return Promise.resolve(response);
		return Promise.reject(new Error(`no route matched ${url}`));
	};
	return do_fetch;
};

describe("run_smoke", () => {
	test("a healthy main target passes both probes", async () => {
		const do_fetch = routing_fetch((url) =>
			url === "https://main.example/health"
				? json_response(200, healthy)
				: url === "https://main.example/"
					? html_response(200, "<html><body>x</body></html>")
					: undefined,
		);
		const probes = await run_smoke({ target: "main", base: "https://main.example", fetch: do_fetch });
		expect(probes.map((probe) => probe.name)).toStrictEqual(["health", "landing"]);
		expect(probes.every((probe) => probe.ok)).toBe(true);
	});

	test("config_ok false fails the health probe naming the missing binding", async () => {
		const do_fetch = routing_fetch((url) =>
			url === "https://main.example/health"
				? json_response(503, { ...healthy, status: "degraded", config_ok: false, missing: ["PIPELINES_SESSIONS"] })
				: url === "https://main.example/"
					? html_response(200, "<html></html>")
					: undefined,
		);
		const probes = await run_smoke({ target: "main", base: "https://main.example", fetch: do_fetch });
		const health = probes.find((probe) => probe.name === "health");
		expect(health?.ok).toBe(false);
		expect(health?.detail).toContain("config_ok is false");
		expect(health?.detail).toContain("PIPELINES_SESSIONS");
	});

	test("a truncated landing page (no </html>) fails even with HTTP 200", async () => {
		const do_fetch = routing_fetch((url) =>
			url === "https://main.example/health"
				? json_response(200, healthy)
				: url === "https://main.example/"
					? html_response(200, "<html><body>truncated…")
					: undefined,
		);
		const probes = await run_smoke({ target: "main", base: "https://main.example", fetch: do_fetch });
		const landing = probes.find((probe) => probe.name === "landing");
		expect(landing?.ok).toBe(false);
		expect(landing?.detail).toContain("</html>");
	});

	test("orchestrator target checks health only", async () => {
		const do_fetch = routing_fetch((url) =>
			url === "https://orch.example/health" ? json_response(200, healthy) : undefined,
		);
		const probes = await run_smoke({ target: "orchestrator", base: "https://orch.example", fetch: do_fetch });
		expect(probes.map((probe) => probe.name)).toStrictEqual(["health"]);
		expect(probes.every((probe) => probe.ok)).toBe(true);
	});

	test("a network error is a probe failure, not a throw", async () => {
		const probes = await run_smoke({ target: "main", base: "https://main.example", fetch: rejecting_fetch });
		expect(probes.every((probe) => !probe.ok)).toBe(true);
	});
});
