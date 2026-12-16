/**
 * Drives the census's page probe (`probes.ts`'s `find_collapsed_text`)
 * against fixture HTML in real Chromium. The `/account` mobile failure this
 * check exists for (an installation row's meta text at roughly one character
 * per line, ~1000px tall) had no old bundle to rerun, so the layout is
 * rebuilt here at unit level.
 *
 * Self-skips where Chromium isn't installed: the gate's `test` job runs
 * `test:census` without `playwright install` (only the e2e/census jobs
 * install it), so this proof runs on dev machines and any browser-equipped
 * environment, and skips cleanly elsewhere.
 */
import { existsSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { chromium } from "playwright";
import { find_collapsed_text } from "./probes";
import { COLLAPSED_MAX_CH, COLLAPSED_MIN_LINES, COLLAPSED_MIN_TEXT, collapsed_text_problem } from "./runs";

const thresholds = { min_lines: COLLAPSED_MIN_LINES, max_ch: COLLAPSED_MAX_CH, min_text: COLLAPSED_MIN_TEXT };
const chromium_installed = existsSync(chromium.executablePath());

const FIXTURE = `<!doctype html><html><head><style>
  body { margin: 0; font: 13px system-ui, sans-serif; }
  .broken { width: 1ch; overflow-wrap: anywhere; }
  .healthy { width: 240px; }
  .badge { display: inline-block; width: 1ch; }
  .glyph { width: 1ch; }
  .vertical { writing-mode: vertical-rl; width: 1ch; height: 120px; }
</style></head><body>
  <div class="broken" id="meta">gho_1a2b3c4d5e6f7g8h9i0j — installed 2026-12-01 · read:org</div>
  <div class="healthy">A normal paragraph, long enough to wrap into several line boxes inside its generous column, must never be reported.</div>
  <span class="badge">12</span>
  <span class="glyph">✓</span>
  <div class="vertical">SIDE PANEL</div>
  <span style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0)">screen reader only installation instructions long enough to wrap into many line boxes</span>
  <div style="display:none">hidden collapsed column text with plenty of characters</div>
</body></html>`;

describe("find_collapsed_text (chromium)", () => {
	test.skipIf(!chromium_installed)("reports the broken /account-shaped column and skips every exemption", async () => {
		const browser = await chromium.launch();
		try {
			const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
			await page.setContent(FIXTURE, { waitUntil: "load" });
			const entries = await page.evaluate(find_collapsed_text, thresholds);
			const broken = entries.find((entry) => entry.selector.includes("#meta"));
			expect(broken?.text).toContain("gho_1a2b3c4d5e6f7g8h9i0j");
			expect(broken?.lines).toBeGreaterThan(20);
			expect(broken !== undefined && broken.width < COLLAPSED_MAX_CH * broken.ch_width).toBe(true);
			const problem = collapsed_text_problem(entries, "fixture (/account)");
			expect(problem).toContain("#meta");
			expect(problem).toContain("lines at");
			// The healthy paragraph, the badge, the glyph, the vertical label,
			// the sr-only span and the display:none block are never reported.
			expect(entries.some((entry) => entry.text.includes("normal paragraph"))).toBe(false);
			expect(entries.some((entry) => entry.text === "12")).toBe(false);
			expect(entries.some((entry) => entry.text === "✓")).toBe(false);
			expect(entries.some((entry) => entry.text.includes("SIDE PANEL"))).toBe(false);
			expect(entries.some((entry) => entry.text.includes("screen reader"))).toBe(false);
			expect(entries.some((entry) => entry.text.includes("hidden collapsed"))).toBe(false);
			await page.close();
		} finally {
			await browser.close();
		}
	});
});
