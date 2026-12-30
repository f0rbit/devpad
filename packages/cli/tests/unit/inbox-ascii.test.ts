/**
 * devpad-inbox (task 3.2/3.3) — the built CLI starts with `// @bun`, and bun re-reads such a file as
 * Latin-1: any literal non-ASCII character in a runtime string prints as mojibake from the published
 * binary. Keep runtime strings ASCII (build glyphs from code points); comments are exempt.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";

const SRC = join(import.meta.dir, "../../src");
// anything outside tab + printable ASCII
const NON_ASCII = /[^\t\r -~]/;
const COMMENT_LINE = /^\s*(\/\/|\/\*|\*)/;

const files = [
	join(SRC, "index.ts"),
	join(SRC, "create-inputs.ts"),
	join(SRC, "task-update.ts"),
	join(SRC, "login.ts"),
	...readdirSync(SRC)
		.filter((name) => name.endsWith("-commands.ts"))
		.map((name) => join(SRC, name)),
	...readdirSync(join(SRC, "inbox")).map((name) => join(SRC, "inbox", name)),
];

describe("published CLI runtime strings are ASCII-only", () => {
	test.each(files)("%s", (file) => {
		const offending = readFileSync(file, "utf8")
			.split("\n")
			.map((line, index) => ({ line, number: index + 1 }))
			.filter(({ line }) => NON_ASCII.test(line) && !COMMENT_LINE.test(line))
			.map(({ number }) => number);
		expect(offending).toEqual([]);
	});
});
