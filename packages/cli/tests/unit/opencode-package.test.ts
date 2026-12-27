/**
 * `@devpad/cli` is also the opencode plugin: `.` is the server part, `./tui`
 * the TUI part. These bundle the plugin entries the way the build script does
 * and load the OUTPUT, and pin the CLI/plugin separation.
 */

import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import pkg from "../../package.json";
import server from "../../src/opencode/index";
import tui from "../../src/opencode/tui";
import { parse_upstream_args, upstream_prompt } from "../../src/opencode/upstream";

const ROOT = join(import.meta.dir, "../..");
const SRC = join(ROOT, "src");

describe("plugin package contract", () => {
	const out = mkdtempSync(join(tmpdir(), "devpad-plugin-"));
	const built = { server: "", tui: "" };

	beforeAll(async () => {
		const result = await Bun.build({
			entrypoints: [join(SRC, "opencode/index.ts"), join(SRC, "opencode/tui.ts")],
			outdir: out,
			target: "bun",
			packages: "bundle",
			external: ["@opencode/plugin"],
		});
		expect(result.success).toBe(true);
		built.server = join(out, "index.js");
		built.tui = join(out, "tui.js");
	});

	afterAll(() => {
		rmSync(out, { recursive: true, force: true });
	});

	test("exports point at the build script's outputs", () => {
		expect(pkg.exports["."]).toBe("./dist/opencode/index.js");
		expect(pkg.exports["./tui"]).toBe("./dist/opencode/tui.js");
		expect(pkg.bin.devpad).toBe("./dist/index.js");
		expect(pkg.scripts.build).toContain(
			"src/opencode/index.ts src/opencode/tui.ts --outdir dist/opencode --target bun",
		);
	});

	test("both parts default-export a plugin definition", () => {
		expect(server.id).toBe("devpad.inbox");
		expect(tui.id).toBe("devpad.inbox.tui");
		expect(typeof server.setup).toBe("function");
		expect(typeof tui.setup).toBe("function");
	});

	test("built entries need no @opencode/plugin", () => {
		for (const file of [built.server, built.tui]) {
			expect(readFileSync(file, "utf8")).not.toContain('from "@opencode/');
		}
	});

	test("the built server part keeps non-ASCII prompt text intact", async () => {
		const script = `
			const plugin = (await import(${JSON.stringify(built.server)})).default;
			let command;
			await plugin.setup({
				command: { transform: async (edit) => edit({ add: (added) => (command = added) }) },
				session: { prompt: async ({ text }) => process.stdout.write(text) },
			});
			await command.execute({ sessionID: "s", prompt: { text: "f0rbit/ui x" }, delivery: "steer" });
		`;
		const run = Bun.spawnSync([process.execPath, "-e", script]);
		expect(run.exitCode).toBe(0);
		expect(run.stdout.toString()).toBe(upstream_prompt(parse_upstream_args("f0rbit/ui x")));
	});

	test("the CLI never imports the plugin", () => {
		const offending = readdirSync(SRC, { recursive: true, encoding: "utf8" })
			.filter((name) => name.endsWith(".ts") && !name.startsWith("opencode"))
			.filter((name) => /from "[^"]*opencode\//.test(readFileSync(join(SRC, name), "utf8")));
		expect(offending).toEqual([]);
	});
});
