import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	check_tokens,
	declared_tokens,
	library_tokens,
	read_baseline,
	token_findings,
	used_tokens,
} from "./check-tokens";

const LIBRARY = library_tokens({
	light: { "--bg": "white", "--fg": "black" },
	dark: { "--bg": "black", "--fg": "white" },
});

const file = (path: string, content: string) => ({ path, content });

describe("check-tokens detection", () => {
	test("library tokens are the union of every theme's keys", () => {
		expect([...library_tokens({ light: { "--a": "1" }, dark: { "--b": "2" } })].toSorted()).toEqual(["--a", "--b"]);
	});

	test("a malformed tokens.json is rejected", () => {
		expect(() => library_tokens({ light: ["--a"] })).toThrow();
	});

	test("reads var() names, with and without fallbacks", () => {
		expect([...used_tokens("color: var(--fg); background: var( --nope , red);")].toSorted()).toEqual([
			"--fg",
			"--nope",
		]);
	});

	test("collects CSS, JSX-style-key and setProperty declarations", () => {
		const text = `.a { --local: 1px; } <div style={{ "--jsx": "1" }} /> el.style.setProperty("--set", "2"); <p style="--inline: 3">`;
		expect([...declared_tokens(text)].toSorted()).toEqual(["--inline", "--jsx", "--local", "--set"]);
	});

	test("library, source-declared and allowlisted tokens are known; the rest are findings keyed file:token", () => {
		const files = [
			file("apps/x/src/a.css", ".a { --local: 1px; color: var(--fg); margin: var(--local); }"),
			file(
				"apps/x/src/b.tsx",
				`<div style={{ color: "var(--allowed)", gap: "var(--local)", background: "var(--ghost)" }} />`,
			),
		];
		expect(token_findings(files, LIBRARY, ["--allowed"])).toEqual(["apps/x/src/b.tsx:--ghost"]);
	});

	test("an unknown token still counts when it has a fallback", () => {
		expect(
			token_findings([file("a.astro", `<style>.a { color: var(--success, var(--bg)); }</style>`)], LIBRARY, []),
		).toEqual(["a.astro:--success"]);
	});

	test("var() inside comments is ignored", () => {
		expect(token_findings([file("a.css", "/* var(--gone) */ .a { color: var(--fg); }")], LIBRARY, [])).toEqual([]);
	});

	test("a declaration inside a comment does not make a token known", () => {
		expect(token_findings([file("a.css", "/* --ghost: 1px; */ .a { color: var(--ghost); }")], LIBRARY, [])).toEqual([
			"a.css:--ghost",
		]);
	});
});

describe("check-tokens baseline", () => {
	test("a missing baseline file means nothing is tolerated", () => {
		expect(read_baseline(join(tmpdir(), "devpad-no-such-token-baseline.json"))).toEqual({
			allowlist: [],
			findings: [],
		});
	});

	test("a present baseline file is read and validated", () => {
		const dir = mkdtempSync(join(tmpdir(), "devpad-token-baseline-"));
		const path = join(dir, "baseline.json");
		writeFileSync(path, JSON.stringify({ allowlist: ["--x"], findings: [] }));
		expect(read_baseline(path)).toEqual({ allowlist: ["--x"], findings: [] });
		writeFileSync(path, JSON.stringify({ findings: [] }));
		expect(() => read_baseline(path)).toThrow();
		rmSync(dir, { recursive: true });
	});
});

describe("check-tokens ratchet", () => {
	const files = [file("apps/x/src/a.tsx", `const s = { color: "var(--item-yellow)" };`)];
	const EMPTY = { allowlist: [], findings: [] };

	test("a clean tree passes with an empty baseline", () => {
		expect(check_tokens([file("apps/x/src/c.css", ".c { color: var(--fg); }")], LIBRARY, EMPTY)).toEqual({
			added: [],
			stale: [],
			redundant: [],
		});
	});

	test("an undefined token fails with an empty baseline", () => {
		expect(check_tokens(files, LIBRARY, EMPTY).added).toEqual(["apps/x/src/a.tsx:--item-yellow"]);
	});

	test("baselined findings pass", () => {
		expect(check_tokens(files, LIBRARY, { allowlist: [], findings: ["apps/x/src/a.tsx:--item-yellow"] })).toEqual({
			added: [],
			stale: [],
			redundant: [],
		});
	});

	test("a baseline entry that no longer occurs fails as stale", () => {
		const report = check_tokens(files, LIBRARY, {
			allowlist: [],
			findings: ["apps/x/src/a.tsx:--item-yellow", "apps/x/src/old.tsx:--bg-subtle"],
		});
		expect(report.stale).toEqual(["apps/x/src/old.tsx:--bg-subtle"]);
	});

	test("an allowlist entry the library or the sources declare is redundant", () => {
		const declaring = [...files, file("apps/x/src/d.css", ".d { --mine: 1px; }")];
		const report = check_tokens(declaring, LIBRARY, {
			allowlist: ["--bg", "--mine", "--external"],
			findings: ["apps/x/src/a.tsx:--item-yellow"],
		});
		expect(report.redundant).toEqual(["--bg", "--mine"]);
	});
});
