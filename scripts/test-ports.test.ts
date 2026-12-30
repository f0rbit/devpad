/**
 * Tests for the per-checkout test port resolver (tests/shared/ports.ts).
 */
import { describe, expect, test } from "bun:test";
import {
	BLOCK_COUNT,
	BLOCK_STRIDE,
	block_index,
	block_ports,
	FIRST_PORT,
	free_block,
	port_conflict,
	repo_root,
	resolve_ports,
} from "../tests/shared/ports";
import { hard_coded_ports, scan } from "./check-test-ports";

describe("hard_coded_ports", () => {
	test("finds none in the tree", async () => {
		expect(await scan()).toStrictEqual([]);
	});

	test("flags a literal test port by file and line", () => {
		const source = 'const a = 1;\nfetch("http://localhost:3001/health");\nfetch("http://127.0.0.1:3793");\n';
		expect(hard_coded_ports("tests/integration/a.test.ts", source)).toHaveLength(2);
		expect(hard_coded_ports("tests/integration/a.test.ts", source)[0]).toStartWith("tests/integration/a.test.ts:2:");
	});

	test("ignores other ports, timeouts and allowlisted files", () => {
		expect(hard_coded_ports("tests/a.ts", 'timeout: 3000, url: "http://localhost:8787"')).toStrictEqual([]);
		expect(hard_coded_ports("tests/integration/network-guard.test.ts", "http://localhost:3001")).toStrictEqual([]);
	});
});

describe("resolve_ports", () => {
	test("is stable for a checkout and differs between checkouts", () => {
		expect(resolve_ports({}, "/repo/one")).toStrictEqual(resolve_ports({}, "/repo/one"));
		expect(resolve_ports({}, "/repo/one")).not.toStrictEqual(resolve_ports({}, "/repo/two"));
		expect(resolve_ports({}, "/repo/one")).toStrictEqual(block_ports(block_index("/repo/one")));
	});

	test("env vars override each port on its own", () => {
		const derived = resolve_ports({}, repo_root);
		expect(resolve_ports({ DEVPAD_TEST_API_PORT: "4100" })).toStrictEqual({ ...derived, api: 4100 });
		expect(
			resolve_ports({ DEVPAD_TEST_APP_PORT: "1", DEVPAD_TEST_API_PORT: "2", DEVPAD_TEST_STUB_PORT: "3" }),
		).toStrictEqual({ app: 1, api: 2, stub: 3 });
	});

	test("rejects an override that is not a port", () => {
		expect(() => resolve_ports({ DEVPAD_TEST_APP_PORT: "nope" })).toThrow("DEVPAD_TEST_APP_PORT");
	});
});

describe("blocks", () => {
	const all = Array.from({ length: BLOCK_COUNT }, (_, index) => Object.values(block_ports(index))).flat();

	test("never share a port", () => {
		expect(new Set(all).size).toBe(BLOCK_COUNT * 3);
		expect(BLOCK_STRIDE).toBeGreaterThanOrEqual(3);
	});

	test("stay between the repo's own ports and the ephemeral range", () => {
		expect(Math.min(...all)).toBe(FIRST_PORT);
		expect(FIRST_PORT).toBeGreaterThan(9229);
		expect(Math.max(...all)).toBeLessThan(49_152);
	});
});

describe("free_block", () => {
	test("moves past a block with any busy port", async () => {
		const taken = block_ports(7).stub;
		expect(await free_block(7, (port) => Promise.resolve(port === taken))).toStrictEqual(block_ports(8));
	});

	test("gives up after the bound", async () => {
		expect(await free_block(0, () => Promise.resolve(true), 3)).toBeNull();
	});
});

describe("port_conflict", () => {
	test("names the port and owner, and accepts a listener from the allowed checkout", async () => {
		const server = Bun.serve({ port: 0, fetch: () => new Response("ok") });
		const port = server.port ?? 0;
		const message = port_conflict(port);
		expect(message).toContain(`test port ${String(port)} is in use by pid ${String(process.pid)}`);
		expect(port_conflict(port, repo_root)).toBeNull();
		expect(port_conflict(port, "/somewhere/else")).toBe(message);
		await server.stop(true);
	});
});
