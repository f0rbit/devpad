import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * The trusted stylesheet the docs render route (`GET /docs/:id/render`)
 * prepends to every document: @f0rbit/ui's generated token CSS (both theme
 * blocks), `color-scheme`, a body base and the shared `prose.css`. The
 * iframe then follows the OS theme with no script, so the
 * `sandbox="allow-same-origin"`-without-`allow-scripts` invariant holds.
 *
 * Import it as a Bun macro (`with { type: "macro" }`): the files are read
 * once at bundle/transpile time and the string is inlined, never read per
 * request. It is NOT run through the CSS-exfil sanitizer (that is for
 * stored user `<style>`); instead it refuses to build if it would ever
 * carry `url(`, `@import` or a `</style` breakout, since the render CSP
 * allows only data: images/fonts.
 */
export function doc_render_css(): string {
	const tokens = readFileSync(fileURLToPath(import.meta.resolve("@f0rbit/ui/styles/tokens")), "utf8");
	const prose = readFileSync(fileURLToPath(import.meta.resolve("./prose.css")), "utf8");
	const base =
		":root{color-scheme:light dark}" +
		"html{background:var(--bg)}" +
		"body{margin:16px;font-family:var(--font);font-size:14px;background:var(--bg);color:var(--fg)}";
	// layered so a document's own (unlayered) <style> always beats the trusted prose rules
	const layered_prose = `@layer docs-prose{${prose}}`;
	const css = [tokens, base, layered_prose].join("\n").replace(/\/\*[\s\S]*?\*\//g, "");
	if (/url\(|@import|<\/style/i.test(css)) {
		// eslint-disable-next-line functional/no-throw-statements -- a build-time macro: failing the bundle is the point
		throw new Error("doc_render_css: trusted docs CSS must not contain url(), @import or </style");
	}
	return css;
}
