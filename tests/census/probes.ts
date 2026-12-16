/**
 * Census page probes: functions serialised into the browser by
 * `page.evaluate`. They live here (not in `census.ts`, a top-level script
 * whose import would run a whole census) so the DOM test can drive them
 * against fixture HTML. Every probe must be self-contained — `page.evaluate`
 * cannot serialise outer-scope references, so thresholds arrive as arguments.
 */
import type { CollapsedText } from "./runs";

export type CollapsedThresholds = { min_lines: number; max_ch: number; min_text: number };

/**
 * Runs in the page: visible text-bearing elements whose layout collapsed —
 * a long string wrapped to roughly one character per line (the `/account`
 * mobile failure: an installation row's meta text ~1ch wide, ~1000px tall;
 * nothing crossed the viewport edge and the content WAS visible, so the
 * overflow and height checks both passed it). Reports the worst offenders,
 * most line boxes first, at most 3.
 *
 * Screens applied here (they need computed styles, so the pure rule in
 * `runs.ts` can't carry them): `writing-mode: vertical-*` labels are
 * intentional narrow columns, and clip-hidden subtrees (`clip`,
 * `clip-path`, `display:none`, `visibility:hidden`, `opacity:0`, including
 * sr-only `clip: rect(0,0,0,0)` patterns) are not user-visible. Overflow is
 * deliberately NOT a screen — collapsed text wraps inside its box and stays
 * visible even under `overflow: hidden`.
 */
export const find_collapsed_text = (thresholds: CollapsedThresholds): CollapsedText[] => {
	// oxlint-disable-next-line unicorn/consistent-function-scoping -- page.evaluate serialises find_collapsed_text alone, so its helpers must live inside it
	const describe = (element: Element): string => {
		const testid = element.getAttribute("data-testid");
		const classes = Array.from(element.classList)
			.slice(0, 3)
			.map((name) => `.${CSS.escape(name)}`);
		return `${element.tagName.toLowerCase()}${element.id === "" ? "" : `#${CSS.escape(element.id)}`}${testid === null ? "" : `[data-testid="${testid}"]`}${classes.join("")}`;
	};
	const path_of = (element: Element): string => {
		const parts: string[] = [];
		for (
			let node: Element | null = element;
			node !== null && node !== document.body && parts.length < 4;
			node = node.parentElement
		)
			parts.unshift(describe(node));
		return parts.join(" > ");
	};
	// oxlint-disable-next-line unicorn/consistent-function-scoping -- page.evaluate serialises find_collapsed_text alone, so its helpers must live inside it
	const hidden = (element: Element): boolean => {
		for (let node: Element | null = element; node !== null; node = node.parentElement) {
			const style = getComputedStyle(node);
			if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return true;
			if (style.getPropertyValue("clip") !== "auto" || style.clipPath !== "none") return true;
			if (style.writingMode.startsWith("vertical")) return true;
		}
		return false;
	};
	// oxlint-disable-next-line unicorn/consistent-function-scoping -- page.evaluate serialises find_collapsed_text alone, so its helpers must live inside it
	const own_text = (element: Element): string => {
		let text = "";
		for (const node of Array.from(element.childNodes))
			if (node.nodeType === Node.TEXT_NODE) text += node.nodeValue ?? "";
		return text.replace(/\s+/g, " ").trim();
	};
	// A container whose text-carrying children will be reported themselves — never report the wrapper.
	const has_text_children = (element: Element): boolean =>
		Array.from(element.children).some((child) => own_text(child) !== "");
	const probes = new Map<string, number>();
	const ch_of = (style: CSSStyleDeclaration): number => {
		const key = `${style.fontFamily}|${style.fontSize}|${style.fontWeight}|${style.fontStyle}|${style.letterSpacing}`;
		const cached = probes.get(key);
		if (cached !== undefined) return cached;
		const probe = document.createElement("span");
		probe.textContent = "000";
		probe.style.cssText = "position:absolute;visibility:hidden;white-space:pre;top:-9999px";
		probe.style.fontFamily = style.fontFamily;
		probe.style.fontSize = style.fontSize;
		probe.style.fontWeight = style.fontWeight;
		probe.style.fontStyle = style.fontStyle;
		probe.style.letterSpacing = style.letterSpacing;
		document.body.appendChild(probe);
		const measured = probe.getBoundingClientRect().width / 3;
		probe.remove();
		const value = measured > 0 ? measured : (parseFloat(style.fontSize) || 16) / 2;
		probes.set(key, value);
		return value;
	};
	const offenders: CollapsedText[] = [];
	for (const element of Array.from(document.body.querySelectorAll("*"))) {
		const text = own_text(element);
		if (text.length < thresholds.min_text) continue;
		if (has_text_children(element)) continue;
		if (hidden(element)) continue;
		const style = getComputedStyle(element);
		const ch = ch_of(style);
		const rect = element.getBoundingClientRect();
		const chrome =
			parseFloat(style.paddingLeft) +
			parseFloat(style.paddingRight) +
			parseFloat(style.borderLeftWidth) +
			parseFloat(style.borderRightWidth);
		const width = Math.max(0, rect.width - chrome);
		if (!(width < thresholds.max_ch * ch)) continue;
		const range = document.createRange();
		range.selectNodeContents(element);
		const lines = Array.from(range.getClientRects()).filter((line) => line.width > 0 && line.height > 0).length;
		if (lines < thresholds.min_lines) continue;
		offenders.push({
			selector: path_of(element),
			width: Math.round(width),
			ch_width: Math.round(ch * 100) / 100,
			text,
			lines,
		});
	}
	return offenders.toSorted((a, b) => b.lines - a.lines).slice(0, 3);
};
