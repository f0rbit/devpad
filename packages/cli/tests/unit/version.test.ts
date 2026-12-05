/**
 * #185 — `devpad --version` used to hard-code "0.1.0". The version now comes
 * from packages/cli/package.json (inlined at bundle time by `bun build`; the
 * publish workflow syncs package.json's version BEFORE building, so the
 * published binary reports the published version).
 */

import { describe, expect, test } from "bun:test";
import package_json from "../../package.json";
import { cli_version } from "../../src/version";

describe("cli_version", () => {
	test("matches packages/cli/package.json's version field", () => {
		expect(cli_version).toBe(package_json.version);
	});

	test("is a non-empty semver-ish string", () => {
		expect(cli_version).toMatch(/^\d+\.\d+\.\d+/);
	});
});
