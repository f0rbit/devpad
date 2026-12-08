import { describe, expect, test } from "bun:test";
import { check_tokens, declared_tokens, token_findings, used_tokens } from "./check-tokens";

const LIBRARY = ":root { --bg: white; --fg: black; } .stack { --stack-gap: 1rem; }";

const file = (path: string, content: string) => ({ path, content });

describe("check-tokens detection", () => {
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
				`<div style={{ color: "var(--allowed)", gap: "var(--stack-gap)", background: "var(--ghost)" }} />`,
			),
		];
		expect(token_findings(files, LIBRARY, ["--allowed"])).toEqual(["apps/x/src/b.tsx:--ghost"]);
	});

	test("an unknown token still counts when it has a fallback", () => {
		expect(
			token_findings([file("a.astro", `<style>.a { color: var(--success-bg, var(--bg)); }</style>`)], LIBRARY, []),
		).toEqual(["a.astro:--success-bg"]);
	});

	test("var() inside comments is ignored", () => {
		expect(token_findings([file("a.css", "/* var(--gone) */ .a { color: var(--fg); }")], LIBRARY, [])).toEqual([]);
	});
});

describe("check-tokens ratchet", () => {
	const files = [file("apps/x/src/a.tsx", `const s = { color: "var(--item-yellow)" };`)];

	test("baselined findings pass", () => {
		expect(check_tokens(files, LIBRARY, { allowlist: [], findings: ["apps/x/src/a.tsx:--item-yellow"] })).toEqual({
			added: [],
			stale: [],
			redundant: [],
		});
	});

	test("a new undefined token fails", () => {
		const report = check_tokens([...files, file("apps/x/src/b.css", ".b { color: var(--text-dark); }")], LIBRARY, {
			allowlist: [],
			findings: ["apps/x/src/a.tsx:--item-yellow"],
		});
		expect(report.added).toEqual(["apps/x/src/b.css:--text-dark"]);
	});

	test("a baseline entry that no longer occurs fails as stale", () => {
		const report = check_tokens(files, LIBRARY, {
			allowlist: [],
			findings: ["apps/x/src/a.tsx:--item-yellow", "apps/x/src/old.tsx:--bg-subtle"],
		});
		expect(report.stale).toEqual(["apps/x/src/old.tsx:--bg-subtle"]);
	});

	test("an allowlist entry that is declared now is redundant", () => {
		const report = check_tokens(files, LIBRARY, { allowlist: ["--bg"], findings: ["apps/x/src/a.tsx:--item-yellow"] });
		expect(report.redundant).toEqual(["--bg"]);
	});
});
