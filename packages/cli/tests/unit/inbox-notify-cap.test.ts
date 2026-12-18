/**
 * devpad-inbox (AD-26, task 6.5) — pure unit tests for the daemon's
 * per-repo notification cap (`apply_notify_cap`). The end-to-end daemon
 * coverage lives in `inbox-daemon.test.ts`; this file pins the pure
 * semantics (rolling-hour pruning, per-repo independence, the
 * repo-less bypass and the one-summary-per-hour rule) with no fs, no
 * provider and no clock beyond injected milliseconds.
 */

import { describe, expect, test } from "bun:test";
import type { InboxItem } from "@devpad/schema/inbox";
import { apply_notify_cap, notify_texts, NOTIFY_HOUR_MS } from "../../src/inbox/daemon";
import { unblocked_item } from "./inbox-fixtures";

const NOW = 1_800_000_000_000;
const now_iso = new Date(NOW).toISOString();
const HOUR_AGO = new Date(NOW - NOTIFY_HOUR_MS - 1).toISOString();
const HALF_HOUR_AGO = new Date(NOW - NOTIFY_HOUR_MS / 2).toISOString();

const issue_item = (number: number): Extract<InboxItem, { kind: "issue_opened" }> => ({
	...unblocked_item(),
	kind: "issue_opened",
	key: `issue_opened:task_${String(number)}`,
	task: { id: `task_${String(number)}`, title: `Issue ${String(number)}`, url: `/todo/task_${String(number)}` },
	issue: { type: "issue", repo: "acme/widgets", number },
	issue_url: `https://github.com/acme/widgets/issues/${String(number)}`,
});

const items = (numbers: readonly number[]): InboxItem[] => numbers.map(issue_item);

/** A needs-you item whose project has no repo — item_repo is null, so the cap cannot key it. */
const repo_less = (index: number): InboxItem => ({
	...unblocked_item({ key: `needs_you:task_${String(index)}` }),
	kind: "needs_you",
	project: { id: "p", slug: "widgets", repo: null },
});

describe("apply_notify_cap (AD-26)", () => {
	test("notifies up to the cap, then suppresses into ONE summary with the held-back count", () => {
		const out = apply_notify_cap(
			items([1, 2, 3, 4, 5, 6, 7]).map((item) => item.key),
			items([1, 2, 3, 4, 5, 6, 7]),
			{
				windows: {},
			},
			5,
			NOW,
		);
		expect(out.notifications.map((notification) => notification.body)).toEqual([
			"Issue 1 (acme/widgets)",
			"Issue 2 (acme/widgets)",
			"Issue 3 (acme/widgets)",
			"Issue 4 (acme/widgets)",
			"Issue 5 (acme/widgets)",
			"2 more new issues in acme/widgets",
		]);
		expect(out.notified).toBe(5);
		expect(out.suppressed).toBe(2);
		expect(out.coalesced).toBe(1);
		expect(out.notify.windows["acme/widgets"]).toEqual({
			sent: [now_iso, now_iso, now_iso, now_iso, now_iso],
			summarized_at: now_iso,
		});
	});

	test("a summary within the rolling hour suppresses further items silently", () => {
		const seeded = {
			windows: {
				"acme/widgets": {
					sent: [HALF_HOUR_AGO, HALF_HOUR_AGO, HALF_HOUR_AGO, HALF_HOUR_AGO, HALF_HOUR_AGO],
					summarized_at: HALF_HOUR_AGO,
				},
			},
		};
		const out = apply_notify_cap(
			items([8, 9]).map((item) => item.key),
			items([8, 9]),
			seeded,
			5,
			NOW,
		);
		expect(out.notifications).toEqual([]);
		expect(out.notified).toBe(0);
		expect(out.suppressed).toBe(2);
		expect(out.coalesced).toBe(0);
		expect(out.notify.windows["acme/widgets"].summarized_at).toBe(HALF_HOUR_AGO);
	});

	test("a window older than the rolling hour is pruned and the repo starts fresh", () => {
		const seeded = {
			windows: {
				"acme/widgets": { sent: [HOUR_AGO, HOUR_AGO, HOUR_AGO, HOUR_AGO, HOUR_AGO], summarized_at: HOUR_AGO },
			},
		};
		const out = apply_notify_cap(
			items([1, 2, 3, 4, 5, 6]).map((item) => item.key),
			items([1, 2, 3, 4, 5, 6]),
			seeded,
			5,
			NOW,
		);
		expect(out.notified).toBe(5);
		expect(out.coalesced).toBe(1);
	});

	test("repos are capped independently and pruned windows drop out of the state", () => {
		const seeded = {
			windows: {
				"acme/depot": {
					sent: [HALF_HOUR_AGO, HALF_HOUR_AGO, HALF_HOUR_AGO, HALF_HOUR_AGO, HALF_HOUR_AGO],
					summarized_at: HALF_HOUR_AGO,
				},
				"acme/stale": { sent: [HOUR_AGO], summarized_at: null },
			},
		};
		const depot_item: InboxItem = { ...issue_item(1), project: { id: "p", slug: "depot", repo: "acme/depot" } };
		const out = apply_notify_cap([depot_item.key], [depot_item], seeded, 5, NOW);
		expect(out.notified).toBe(0);
		expect(out.suppressed).toBe(1);
		expect(out.coalesced).toBe(0);
		// The pruned repo is gone; the fresh one keeps its window.
		expect(Object.keys(out.notify.windows)).toEqual(["acme/depot"]);
	});

	test("items with no repo bypass the cap and notify as before", () => {
		const list = [repo_less(1), repo_less(2), repo_less(3), repo_less(4), repo_less(5), repo_less(6)];
		const out = apply_notify_cap(
			list.map((item) => item.key),
			list,
			{ windows: {} },
			5,
			NOW,
		);
		expect(out.notified).toBe(6);
		expect(out.suppressed).toBe(0);
		expect(out.coalesced).toBe(0);
		expect(out.notify.windows).toEqual({});
	});

	test("notify_texts keeps the kind + repo shape used by the per-item path", () => {
		expect(notify_texts(issue_item(12))).toEqual({
			title: "devpad: issue opened",
			body: "Issue 12 (acme/widgets)",
		});
	});
});
