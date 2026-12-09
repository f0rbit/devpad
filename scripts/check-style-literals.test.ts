import { describe, expect, test } from "bun:test";
import {
	check_style_literals,
	literals_in,
	literal_findings,
	report_failures,
	seed_ceiling,
	style_attr_count,
} from "./check-style-literals";

const file = (path: string, content: string) => ({ path, content });

describe("check-style-literals detection", () => {
	test("hex colours of every length; entities, issue refs in comments and url fragments are ignored", () => {
		const text = `// fixes #155
const a = "#abc"; const b = "#abcd"; const c = "#AABBCC"; const d = "#aabbccdd";
<p>&#123;</p> <a href="/x#bad">x</a> {/* #fed */}`;
		expect(literals_in(file("a.tsx", text))).toEqual(["#abc", "#abcd", "#aabbcc", "#aabbccdd"]);
	});

	test("rgb/rgba/hsl/hsla/oklch calls, including relative oklch(from var(--x) …)", () => {
		const css = `.a { color: rgb(1 2 3); background: rgba(0, 0, 0, 0.5); border-color: hsl(10 20% 30%); outline-color: hsla(1,2%,3%,.4); fill: oklch(50% 0.1 290); stroke: oklch(from var(--text-link) l c h / 0.25); }`;
		expect(literals_in(file("a.astro", `<style>${css}</style>`))).toEqual([
			"rgb(1 2 3)",
			"rgba(0, 0, 0, 0.5)",
			"hsl(10 20% 30%)",
			"hsla(1,2%,3%,.4)",
			"oklch(50% 0.1 290)",
			"oklch(from var(--text-link) l c h / 0.25)",
		]);
	});

	test("named colours count in colour properties (CSS and camelCase JS keys), not elsewhere", () => {
		const tsx = `<p style={{ color: "red", backgroundColor: "white", borderColor: "transparent" }} data-variant="red" />`;
		expect(literals_in(file("a.tsx", tsx))).toEqual(["red", "white"]);
		expect(
			literals_in(file("b.astro", `<style>.x { background: white; display: block; color: currentColor; }</style>`)),
		).toEqual(["white"]);
	});

	test("color-mix counts only when it names a colour", () => {
		const tsx = `const a = "color-mix(in srgb, var(--fg-muted) 70%, green)"; const b = "color-mix(in srgb, var(--accent) 20%, transparent)";`;
		expect(literals_in(file("a.tsx", tsx))).toEqual(["color-mix(in srgb, var(--fg-muted) 70%, green)"]);
	});

	test(".css custom-property definitions are exempt; the same definition in tsx is not", () => {
		const css = ":root { --item-red: oklch(0.95 0.05 20); } .pr { color: #8957e5; }";
		expect(literals_in(file("a.css", css))).toEqual(["#8957e5"]);
		expect(literals_in(file("a.tsx", `<div style={{ "--x": "#123456" }} />`))).toEqual(["#123456"]);
	});

	test("counts style= attributes in tsx/astro only", () => {
		expect(style_attr_count(file("a.tsx", `<a style={{ x: 1 }} /> <b style="y" /> // style= in a comment`))).toBe(2);
		expect(style_attr_count(file("a.css", ".a { } /* style= */"))).toBe(0);
	});
});

describe("check-style-literals: zero-tolerance literals, style= ceiling", () => {
	const base_file = file("apps/x/src/a.tsx", `<p style={{ width: "1px" }} /> <p style={{ width: "2px" }} />`);
	const ceiling = { style_attrs: { "apps/x/src/a.tsx": { count: 2, why: "data-driven widths" } } };

	test("a tree within its ceiling and with no literals passes", () => {
		expect(literal_findings([base_file])).toEqual({ literals: {}, style_attrs: { "apps/x/src/a.tsx": 2 } });
		expect(report_failures(check_style_literals([base_file], ceiling))).toEqual([]);
	});

	test("any colour literal fails — there is no literal baseline", () => {
		const edited = file(base_file.path, `${base_file.content}\nconst C = "#6fcf97"; const D = "#6fcf97";`);
		expect(report_failures(check_style_literals([edited], ceiling))).toEqual([
			"  colour literal apps/x/src/a.tsx:#6fcf97 (x2) — use a token (literals are zero-tolerance)",
		]);
	});

	test("a relative oklch(from var(--x) …) fails like any literal", () => {
		const css = file("apps/x/src/a.css", ".code { background: oklch(from var(--border) 23% 0.017 h); }");
		expect(report_failures(check_style_literals([base_file, css], ceiling))).toEqual([
			"  colour literal apps/x/src/a.css:oklch(from var(--border) 23% 0.017 h) (x1) — use a token (literals are zero-tolerance)",
		]);
	});

	test("a new style= fails; a lower style= count fails until the ceiling is lowered", () => {
		const more = file(base_file.path, `${base_file.content} <i style={{ top: 0 }} />`);
		expect(report_failures(check_style_literals([more], ceiling))).toEqual([
			"  MORE style= in apps/x/src/a.tsx: 3 > ceiling 2 — use a class or component",
		]);
		const fewer = file(
			base_file.path,
			base_file.content.replace(`<p style={{ width: "2px" }} />`, `<p class="w-2" />`),
		);
		expect(report_failures(check_style_literals([fewer], ceiling))).toEqual([
			"  FEWER style= in apps/x/src/a.tsx: lower the ceiling to 1",
		]);
	});

	test("style= in a file with no ceiling entry fails; a stale entry fails", () => {
		const other = file("apps/x/src/new.astro", `<div style="gap: 1rem"></div>`);
		expect(report_failures(check_style_literals([base_file, other], ceiling))).toEqual([
			"  MORE style= in apps/x/src/new.astro: 1 > ceiling 0 — use a class or component",
		]);
		expect(report_failures(check_style_literals([], ceiling))).toEqual([
			"  STALE style= ceiling for apps/x/src/a.tsx — remove it",
		]);
	});

	test("a ceiling entry without a why fails", () => {
		const unjustified = { style_attrs: { "apps/x/src/a.tsx": { count: 2, why: " " } } };
		expect(report_failures(check_style_literals([base_file], unjustified))).toEqual([
			"  style= ceiling for apps/x/src/a.tsx has no `why` — say why the style is dynamic",
		]);
	});

	test("--seed keeps existing reasons and leaves new entries unjustified", () => {
		const found = { literals: {}, style_attrs: { "apps/x/src/a.tsx": 1, "apps/x/src/b.tsx": 3 } };
		expect(seed_ceiling(found, ceiling)).toEqual({
			style_attrs: {
				"apps/x/src/a.tsx": { count: 1, why: "data-driven widths" },
				"apps/x/src/b.tsx": { count: 3, why: "" },
			},
		});
	});
});
