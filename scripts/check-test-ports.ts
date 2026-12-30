#!/usr/bin/env bun
/**
 * Test ports are per checkout (tests/shared/ports.ts). A literal localhost port in
 * tests/ or playwright.config.ts would talk to whichever checkout owns it.
 */
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const PATTERN = /(localhost|127\.0\.0\.1|\[::1\]):(3000|3001|3793)\b/i;

// Strings that are only parsed or compared, never connected to.
const ALLOWED = new Set(["tests/integration/network-guard.test.ts"]);

export const hard_coded_ports = (path: string, source: string): string[] => {
	if (ALLOWED.has(path)) return [];
	return source
		.split("\n")
		.flatMap((line, index) => (PATTERN.test(line) ? [`${path}:${String(index + 1)}: ${line.trim()}`] : []));
};

export const scan = async (): Promise<string[]> => {
	const tests = await Array.fromAsync(new Bun.Glob("tests/**/*.{ts,tsx,js,mjs,json,toml}").scan({ cwd: ROOT }));
	const paths = [...tests, "playwright.config.ts"].toSorted();
	const found = await Promise.all(
		paths.map(async (path) => hard_coded_ports(path, await Bun.file(resolve(ROOT, path)).text())),
	);
	return found.flat();
};

if (import.meta.main) {
	const found = await scan();
	if (found.length > 0) {
		process.stderr.write(`Hard-coded test ports; use TEST_BASE_URL or tests/shared/ports.ts:\n${found.join("\n")}\n`);
		process.exit(1);
	}
	process.stdout.write("No hard-coded test ports.\n");
}
