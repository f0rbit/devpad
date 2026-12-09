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
 * Colour literals are ZERO-TOLERANCE (ui-system phase 5): any literal fails,
 * keyed `file:literal` with an occurrence count. There is no literal baseline.
 *
 * Inline `style=` attributes (`.tsx`/`.astro`) stay a blocking per-file
 * CEILING in `check-style-literals.baseline.json`: only dynamic, data-driven
 * styles belong there (canvas positions/transforms, data-driven tag colours,
 * proportional bar widths), each entry carrying a `why`. A count above its
 * ceiling (or a file with no entry) fails; a count below it fails with "lower
 * the ceiling to N"; an entry with an empty `why` fails. Static layout belongs
 * in a class.
 *
 * `--seed` rewrites the ceiling to the current counts, keeping existing `why`
 * strings (a new entry gets an empty `why`, which then fails until justified).
 * Never use it to absorb a new static style.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
	balanced_end,
	compare_counts,
	type CountDelta,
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

const ceiling_entry_schema = z.object({ count: z.number().int().positive(), why: z.string() });
const baseline_schema = z.object({ style_attrs: z.record(z.string(), ceiling_entry_schema) });
export type StyleCeiling = z.infer<typeof baseline_schema>;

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

export type LiteralFindings = { literals: Record<string, number>; style_attrs: Record<string, number> };

export const literal_findings = (files: readonly SourceFile[]): LiteralFindings => {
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
	literals: CountDelta[];
	style_attrs: { increased: CountDelta[]; decreased: CountDelta[] };
	unjustified: string[];
};

const ceiling_counts = (ceiling: StyleCeiling): Record<string, number> =>
	Object.fromEntries(Object.entries(ceiling.style_attrs).map(([key, entry]) => [key, entry.count]));

export const check_style_literals = (files: readonly SourceFile[], ceiling: StyleCeiling): LiteralReport => {
	const found = literal_findings(files);
	return {
		literals: compare_counts(found.literals, {}).increased,
		style_attrs: compare_counts(found.style_attrs, ceiling_counts(ceiling)),
		unjustified: Object.entries(ceiling.style_attrs)
			.filter(([, entry]) => entry.why.trim() === "")
			.map(([key]) => key)
			.toSorted(),
	};
};

export const report_failures = (report: LiteralReport): string[] => [
	...report.literals.map(
		(delta) => `  colour literal ${delta.key} (x${String(delta.found)}) — use a token (literals are zero-tolerance)`,
	),
	...report.style_attrs.increased.map(
		(delta) =>
			`  MORE style= in ${delta.key}: ${String(delta.found)} > ceiling ${String(delta.baseline)} — use a class or component`,
	),
	...report.style_attrs.decreased.map((delta) =>
		delta.found === 0
			? `  STALE style= ceiling for ${delta.key} — remove it`
			: `  FEWER style= in ${delta.key}: lower the ceiling to ${String(delta.found)}`,
	),
	...report.unjustified.map((key) => `  style= ceiling for ${key} has no \`why\` — say why the style is dynamic`),
];

const baseline_path = join(import.meta.dir, "check-style-literals.baseline.json");

export const seed_ceiling = (found: LiteralFindings, previous: StyleCeiling | null): StyleCeiling => {
	const reasons: Partial<StyleCeiling["style_attrs"]> = previous?.style_attrs ?? {};
	return {
		style_attrs: Object.fromEntries(
			Object.entries(found.style_attrs).map(([key, count]) => [key, { count, why: reasons[key]?.why ?? "" }]),
		),
	};
};

const run = (): number => {
	const files = read_ui_sources(repo_root, EXTS);
	if (seeding()) {
		const previous = existsSync(baseline_path) ? read_json(baseline_path, baseline_schema) : null;
		const ceiling = seed_ceiling(literal_findings(files), previous);
		write_json(baseline_path, ceiling);
		write(
			`style-literal check: seeded the style= ceiling for ${String(Object.keys(ceiling.style_attrs).length)} file(s) — justify every entry's \`why\``,
		);
		return 0;
	}
	const failures = report_failures(check_style_literals(files, read_json(baseline_path, baseline_schema)));
	if (failures.length === 0) {
		write(`style-literal check: ${String(files.length)} files, 0 colour literals, style= within ceiling`);
		return 0;
	}
	write("style-literal check failed (style= ceiling: scripts/check-style-literals.baseline.json):");
	for (const line of failures) write(line);
	return 1;
};

if (import.meta.main) process.exit(run());
