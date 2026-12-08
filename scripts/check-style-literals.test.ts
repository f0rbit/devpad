import { describe, expect, test } from "bun:test";
import {
	check_style_literals,
	literals_in,
	literal_findings,
	report_failures,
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

describe("check-style-literals ratchet", () => {
	const base_file = file(
		"apps/x/src/a.tsx",
		`const C = { pass: "#6fcf97" }; <p style={{ width: "1px" }} /> <p style={{ width: "2px" }} />`,
	);
	const baseline = { literals: { "apps/x/src/a.tsx:#6fcf97": 1 }, style_attrs: { "apps/x/src/a.tsx": 2 } };

	test("the seeded baseline passes", () => {
		expect(literal_findings([base_file])).toEqual(baseline);
		expect(report_failures(check_style_literals([base_file], baseline))).toEqual([]);
	});

	test("adding `color: #f00` to a tsx file fails", () => {
		const edited = file(base_file.path, `${base_file.content}\n<span style={{ color: "#f00" }} />`);
		const failures = report_failures(
			check_style_literals([edited], { ...baseline, style_attrs: { "apps/x/src/a.tsx": 3 } }),
		);
		expect(failures).toEqual(["  NEW colour literal apps/x/src/a.tsx:#f00 (x1) — use a token"]);
	});

	test("a repeated literal above its baselined count fails", () => {
		const edited = file(base_file.path, `${base_file.content}\nconst D = "#6fcf97";`);
		expect(report_failures(check_style_literals([edited], baseline))).toEqual([
			"  MORE colour literal apps/x/src/a.tsx:#6fcf97: 2 > baseline 1 — use a token",
		]);
	});

	test("a literal that no longer occurs fails as stale", () => {
		const edited = file(base_file.path, base_file.content.replace(`"#6fcf97"`, `"var(--success-fg)"`));
		expect(report_failures(check_style_literals([edited], baseline))).toEqual([
			"  STALE baseline entry apps/x/src/a.tsx:#6fcf97 no longer occurs — remove it",
		]);
	});

	test("a new style= fails; a lower style= count fails until the baseline is lowered", () => {
		const more = file(base_file.path, `${base_file.content} <i style={{ top: 0 }} />`);
		expect(report_failures(check_style_literals([more], baseline))).toEqual([
			"  MORE style= in apps/x/src/a.tsx: 3 > baseline 2 — use a class or component",
		]);
		const fewer = file(
			base_file.path,
			base_file.content.replace(`<p style={{ width: "2px" }} />`, `<p class="w-2" />`),
		);
		expect(report_failures(check_style_literals([fewer], baseline))).toEqual([
			"  FEWER style= in apps/x/src/a.tsx: lower the baseline to 1",
		]);
		expect(
			report_failures(check_style_literals([fewer], { ...baseline, style_attrs: { "apps/x/src/a.tsx": 1 } })),
		).toEqual([]);
	});

	test("style= in a file with no baseline fails", () => {
		const other = file("apps/x/src/new.astro", `<div style="gap: 1rem"></div>`);
		expect(report_failures(check_style_literals([base_file, other], baseline))).toEqual([
			"  MORE style= in apps/x/src/new.astro: 1 > baseline 0 — use a class or component",
		]);
	});
});
