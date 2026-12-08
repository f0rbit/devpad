#!/usr/bin/env bun
/**
 * @module scripts/check-style-literals
 *
 * UI guardrail (ui-system plan, phase 0): colour literals and inline `style=`
 * attributes in `apps/{name}/src/**` and `packages/core/src/ui/**`.
 *
 * Scope: `.tsx` and `.astro` (whole file — markup, inline `style` strings and
 * objects, `<style>` blocks, frontmatter) AND `.css`. The plan's architecture
 * decision is "one script covers .tsx, .astro and .css consistently": colour
 * debt that lives in app stylesheets (e.g. media's GitHub PR-state hexes in
 * `apps/media/src/main.css`) is exactly what the guardrail exists to catch.
 * One exemption, `.css` files only: the VALUE of a custom-property declaration
 * (`--x: oklch(…)`) — a stylesheet token definition is the sanctioned home for
 * a raw colour. The same declaration inside a `.tsx`/`.astro` still counts.
 *
 * A colour literal is:
 *   - a hex colour (`#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`; `&#123;` entities
 *     and comments are ignored),
 *   - an `rgb(`/`rgba(`/`hsl(`/`hsla(`/`oklch(` call — INCLUDING the relative
 *     form `oklch(from var(--x) l c h / a)`: it hard-codes channels/alpha
 *     against a token instead of using a token, so it bypasses the tone
 *     system exactly like an absolute literal (key: the whole call),
 *   - a `color-mix(` whose arguments name a CSS named colour (key: the whole
 *     call; a `color-mix` over tokens only is fine),
 *   - a CSS named colour used as the value of a colour property (`color`,
 *     `background`, `border*`, `fill`, `stroke`, `outline*`, shadows, … — in
 *     CSS or as a camelCase JS style key). `transparent`/`currentColor` are
 *     not palette colours and never count.
 *
 * Ratchet: literal findings are keyed `file:literal` with an occurrence count;
 * per-file `style=` attribute counts (`.tsx`/`.astro`) are keyed by file. Every
 * count may only go DOWN: a count above its baseline (or a key with no baseline)
 * fails; a count below its baseline fails with "lower the baseline to N".
 *
 * `--seed` rewrites the baseline from the current tree. It exists for phase
 * bootstrap ONLY — never use it to absorb a new violation.
 */
import { join } from "node:path";
import { z } from "zod";
import {
	balanced_end,
	compare_counts,
	type CountDelta,
	count_map_schema,
	kind_of,
	mask,
	read_json,
	read_ui_sources,
	repo_root,
	seeding,
	type SourceFile,
	strip_comments,
	tally,
	write,
	write_json,
} from "./ui-ratchet";

const EXTS = [".tsx", ".astro", ".css"];

const NAMED_COLOURS = new Set(
	(
		"aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown " +
		"burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan " +
		"darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid " +
		"darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet " +
		"deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro " +
		"ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki " +
		"lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow " +
		"lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray " +
		"lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine " +
		"mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise " +
		"mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab " +
		"orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru " +
		"pink plum powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown " +
		"seagreen seashell sienna silver skyblue slateblue slategray slategrey snow springgreen steelblue tan " +
		"teal thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen"
	).split(" "),
);

const COLOUR_PROPS =
	/^(?:color|background(?:-color)?|border(?:-(?:top|right|bottom|left|block|inline)(?:-(?:start|end))?)?(?:-color)?|outline(?:-color)?|fill|stroke|box-shadow|text-shadow|text-decoration(?:-color)?|caret-color|accent-color|column-rule(?:-color)?|stop-color|flood-color|lighting-color|--[\w-]+)$/;

const HEX_RE = /(?<![&\w#])#(?:[\da-f]{8}|[\da-f]{6}|[\da-f]{3,4})(?![\w-])/gi;
const COLOUR_FN_RE = /\b(?:rgba?|hsla?|oklch)\(/gi;
const COLOR_MIX_RE = /\bcolor-mix\(/gi;
const DECL_RE = /["']?([a-zA-Z-]+)["']?\s*:\s*([^;{}\n]+)/g;
const STYLE_ATTR_RE = /(?<![\w-])style\s*=/g;

const baseline_schema = z.object({
	literals: count_map_schema,
	style_attrs: count_map_schema,
});
export type LiteralBaseline = z.infer<typeof baseline_schema>;

const normalise = (literal: string): string => literal.replace(/\s+/g, " ").toLowerCase();

const kebab = (prop: string): string => prop.replace(/[A-Z]/g, (char) => `-${char.toLowerCase()}`);

const words_of = (value: string): string[] =>
	[...value.replace(/var\([^)]*\)/g, " ").matchAll(/(?<![\w-])[a-z]+(?![\w-])/gi)].map((match) =>
		match[0].toLowerCase(),
	);

/** `.css`: mask custom-property declaration values (token definitions are exempt). */
const mask_token_definitions = (text: string): string => {
	let out = text;
	for (const match of text.matchAll(/(?<![\w-])--[\w-]+\s*:([^;{}]*)/g))
		out = mask(out, match.index + match[0].length - match[1].length, match.index + match[0].length);
	return out;
};

type Scan = { text: string; literals: string[] };

const take_calls = (scan: Scan, pattern: RegExp, keep: (call: string) => boolean): Scan => {
	let text = scan.text;
	const literals = [...scan.literals];
	for (const match of scan.text.matchAll(pattern)) {
		const end = balanced_end(scan.text, match.index + match[0].length - 1);
		const call = scan.text.slice(match.index, end);
		if (!keep(call)) continue;
		literals.push(normalise(call));
		text = mask(text, match.index, end);
	}
	return { text, literals };
};

const take_hex = (scan: Scan): Scan => {
	let text = scan.text;
	const literals = [...scan.literals];
	for (const match of scan.text.matchAll(HEX_RE)) {
		literals.push(match[0].toLowerCase());
		text = mask(text, match.index, match.index + match[0].length);
	}
	return { text, literals };
};

const take_named = (scan: Scan): Scan => {
	const literals = [...scan.literals];
	for (const match of scan.text.matchAll(DECL_RE)) {
		if (!COLOUR_PROPS.test(kebab(match[1]))) continue;
		for (const word of words_of(match[2])) if (NAMED_COLOURS.has(word)) literals.push(word);
	}
	return { text: scan.text, literals };
};

/** Every colour literal in one file, one entry per occurrence. */
export const literals_in = (file: SourceFile): string[] => {
	const kind = kind_of(file.path);
	const stripped = strip_comments(file.content, kind);
	const text = kind === "css" ? mask_token_definitions(stripped) : stripped;
	const with_mix = take_calls({ text, literals: [] }, COLOR_MIX_RE, (call) =>
		words_of(call.replace(/^color-mix\(/i, "")).some((word) => NAMED_COLOURS.has(word)),
	);
	const with_fns = take_calls(with_mix, COLOUR_FN_RE, () => true);
	return take_named(take_hex(with_fns)).literals;
};

export const style_attr_count = (file: SourceFile): number => {
	const kind = kind_of(file.path);
	if (kind !== "tsx" && kind !== "astro") return 0;
	return [...strip_comments(file.content, kind).matchAll(STYLE_ATTR_RE)].length;
};

export const literal_findings = (files: readonly SourceFile[]): LiteralBaseline => {
	const style_attrs: Record<string, number> = {};
	for (const file of files) {
		const count = style_attr_count(file);
		if (count > 0) style_attrs[file.path] = count;
	}
	return {
		literals: tally(files.flatMap((file) => literals_in(file).map((literal) => `${file.path}:${literal}`))),
		style_attrs,
	};
};

export type LiteralReport = {
	literals: { increased: CountDelta[]; decreased: CountDelta[] };
	style_attrs: { increased: CountDelta[]; decreased: CountDelta[] };
};

export const check_style_literals = (files: readonly SourceFile[], baseline: LiteralBaseline): LiteralReport => {
	const found = literal_findings(files);
	return {
		literals: compare_counts(found.literals, baseline.literals),
		style_attrs: compare_counts(found.style_attrs, baseline.style_attrs),
	};
};

export const report_failures = (report: LiteralReport): string[] => [
	...report.literals.increased.map((delta) =>
		delta.baseline === 0
			? `  NEW colour literal ${delta.key} (x${String(delta.found)}) — use a token`
			: `  MORE colour literal ${delta.key}: ${String(delta.found)} > baseline ${String(delta.baseline)} — use a token`,
	),
	...report.literals.decreased.map((delta) =>
		delta.found === 0
			? `  STALE baseline entry ${delta.key} no longer occurs — remove it`
			: `  FEWER colour literal ${delta.key}: lower the baseline to ${String(delta.found)}`,
	),
	...report.style_attrs.increased.map(
		(delta) =>
			`  MORE style= in ${delta.key}: ${String(delta.found)} > baseline ${String(delta.baseline)} — use a class or component`,
	),
	...report.style_attrs.decreased.map((delta) =>
		delta.found === 0
			? `  STALE style= baseline for ${delta.key} — remove it`
			: `  FEWER style= in ${delta.key}: lower the baseline to ${String(delta.found)}`,
	),
];

const baseline_path = join(import.meta.dir, "check-style-literals.baseline.json");

const run = (): number => {
	const files = read_ui_sources(repo_root, EXTS);
	if (seeding()) {
		const found = literal_findings(files);
		write_json(baseline_path, found);
		write(
			`style-literal check: seeded ${String(Object.keys(found.literals).length)} literal key(s), ${String(Object.keys(found.style_attrs).length)} style= file(s) — phase bootstrap only`,
		);
		return 0;
	}
	const failures = report_failures(check_style_literals(files, read_json(baseline_path, baseline_schema)));
	if (failures.length === 0) {
		write(`style-literal check: ${String(files.length)} files, 0 new literals, no style= growth`);
		return 0;
	}
	write("style-literal check failed (scripts/check-style-literals.baseline.json):");
	for (const line of failures) write(line);
	return 1;
};

if (import.meta.main) process.exit(run());
