import type { PulseErrorIssue, PulseEventRow, PulseSummary } from "@devpad/api";
import { describe, expect, test } from "bun:test";
import { PulseErrorsResultSchema } from "@devpad/schema/pulse";
import {
	classify_read_error,
	day_ms,
	delta,
	error_view,
	event_meta,
	latency_series,
	log_view,
	minute_label,
	overview_series,
	parse_range,
	parse_tab,
	previous_window,
	pulse_href,
	route_of,
	summary_kpis,
	widget_series,
} from "./pulse-model";

const summary = (over: Partial<PulseSummary> = {}): PulseSummary => ({
	pageviews: 1000,
	sessions: 400,
	events_total: 2000,
	errors: 3,
	request_count: 1200,
	p95_latency_ms: 184,
	by_day: [],
	...over,
});

const row = (over: Partial<PulseEventRow> = {}): PulseEventRow => ({
	id: 7,
	project_id: "p",
	name: "error",
	ts: 0,
	session_id: "s",
	url: null,
	referrer: null,
	user_agent: null,
	country: null,
	level: null,
	release: null,
	error_fingerprint: null,
	properties: null,
	...over,
});

describe("url state", () => {
	test("unknown tab and range fall back to the defaults", () => {
		expect(parse_tab("garbage")).toBe("overview");
		expect(parse_tab(null)).toBe("overview");
		expect(parse_tab("logs")).toBe("logs");
		expect(parse_range("1y")).toBe("7d");
		expect(parse_range("30d")).toBe("30d");
	});

	test("hrefs omit default params and keep the other one", () => {
		expect(pulse_href("devpad", "overview", "7d")).toBe("/project/devpad/pulse");
		expect(pulse_href("devpad", "errors", "7d")).toBe("/project/devpad/pulse?tab=errors");
		expect(pulse_href("devpad", "overview", "24h")).toBe("/project/devpad/pulse?range=24h");
		expect(pulse_href("devpad", "logs", "30d")).toBe("/project/devpad/pulse?tab=logs&range=30d");
	});

	test("the previous window ends where the current one starts", () => {
		const day = 24 * 60 * 60 * 1000;
		expect(previous_window("24h", 10 * day)).toEqual({ from: 8 * day, to: 9 * day });
	});
});

describe("by_day → MiniChart series", () => {
	const by_day = [
		{ date: "2026-12-01", pageviews: 10, sessions: 4, errors: 0 },
		{ date: "2026-12-02", pageviews: 12, sessions: 5, errors: 2 },
	];

	test("pageviews on the main band, errors stacked under it in the error tone", () => {
		const [main, sub] = overview_series(by_day);
		expect(main).toEqual({
			id: "pageviews",
			label: "pageviews",
			points: [
				{ x: Date.UTC(2026, 11, 1), y: 10 },
				{ x: Date.UTC(2026, 11, 2), y: 12 },
			],
		});
		expect(sub.band).toBe("sub");
		expect(sub.tone).toBe("error");
		expect(sub.points.map((p) => p.y)).toEqual([0, 2]);
	});

	test("empty and single-day summaries map to empty / one-point series", () => {
		expect(overview_series([]).map((s) => s.points.length)).toEqual([0, 0]);
		expect(widget_series([by_day[0]])[0].points).toEqual([{ x: Date.UTC(2026, 11, 1), y: 10 }]);
	});

	test("an unparseable day is dropped, never plotted", () => {
		expect(day_ms("not a date")).toBeNull();
		expect(widget_series([{ date: "??", pageviews: 1, sessions: 1, errors: 0 }])[0].points).toEqual([]);
	});

	test("latency nulls become gaps", () => {
		const series = latency_series({
			percentiles: {},
			by_minute: [
				{ ts: 1, p50: 10, p95: null, p99: 30 },
				{ ts: 2, p50: 11, p95: 21, p99: null },
			],
		});
		expect(series.map((s) => s.points.length)).toEqual([2, 1, 1]);
		expect(latency_series(null).every((s) => s.points.length === 0)).toBe(true);
	});
});

describe("delta tone", () => {
	test("more traffic is good, more errors and slower p95 are bad", () => {
		expect(delta(108, 100, "percent", "up")).toEqual({ text: "+8%", tone: "success" });
		expect(delta(92, 100, "percent", "up")).toEqual({ text: "−8%", tone: "error" });
		expect(delta(5, 3, "count", "down")).toEqual({ text: "+2", tone: "error" });
		expect(delta(206, 184, "ms", "down")).toEqual({ text: "+22ms", tone: "error" });
		expect(delta(160, 184, "ms", "down")).toEqual({ text: "−24ms", tone: "success" });
	});

	test("no change is neutral", () => {
		expect(delta(100, 100, "percent", "up")).toEqual({ text: "±0%", tone: "neutral" });
	});

	test("missing data yields no delta, a zero baseline falls back to a count", () => {
		expect(delta(5, null, "count", "down")).toBeNull();
		expect(delta(null, 5, "ms", "down")).toBeNull();
		expect(delta(5, 0, "percent", "up")).toEqual({ text: "+5", tone: "success" });
	});

	test("kpis carry no deltas without previous-window data", () => {
		const kpis = summary_kpis(summary(), null);
		expect(kpis.every((k) => k.delta === null)).toBe(true);
		const empty_previous = summary({ pageviews: 0, sessions: 0, events_total: 0, errors: 0, request_count: 0 });
		expect(summary_kpis(summary(), empty_previous).every((k) => k.delta === null)).toBe(true);
	});

	test("kpis tone each delta by its own direction", () => {
		const kpis = summary_kpis(summary({ errors: 5, p95_latency_ms: 206 }), summary());
		const by_id = Object.fromEntries(kpis.map((k) => [k.id, k]));
		expect(by_id.errors.delta).toEqual({ text: "+2", tone: "error" });
		expect(by_id.p95.delta).toEqual({ text: "+22ms", tone: "error" });
		expect(by_id.p95.value).toBe("206 ms");
		expect(by_id.pageviews.delta?.tone).toBe("neutral");
	});
});

describe("event rows", () => {
	test("errors read the exception conventions defensively", () => {
		const issue: PulseErrorIssue = {
			fingerprint: "f",
			count: 12,
			first_seen: 0,
			last_seen: 1,
			sample: row({
				level: "error",
				url: "https://devpad.tools/project/x/pipeline?tab=runs",
				release: "v2.6.24",
				properties: {
					"exception.type": "TypeError",
					"exception.message": "gate_type is not a function",
					exception: { stacktrace: "at gate_type (stage-gate.tsx:1)" },
				},
			}),
		};
		const view = error_view(issue);
		expect(view.chip).toBe("TypeError");
		expect(view.variant).toBe("error");
		expect(view.message).toBe("gate_type is not a function");
		expect(event_meta(view)).toBe("/project/x/pipeline?tab=runs · v2.6.24");
		expect(view.detail).toEqual({ label: "stack trace", code: "at gate_type (stage-gate.tsx:1)" });
	});

	test("missing or mistyped properties degrade without throwing", () => {
		const view = error_view({
			fingerprint: "f",
			count: 1,
			first_seen: 0,
			last_seen: 0,
			sample: row({ properties: { "exception.message": 42, exception: "not an object" } }),
		});
		expect(view.chip).toBe("error");
		expect(view.message).toBe("(no message)");
		expect(view.detail?.label).toBe("payload");
		expect(event_meta(view)).toBe("");
	});

	test("logs read properties.message and fall back to the id", () => {
		expect(log_view(row({ level: "warn", properties: { message: "slow query" } })).message).toBe("slow query");
		const bare = log_view(row());
		expect(bare.message).toBe("log #7");
		expect(bare.chip).toBe("info");
		expect(bare.detail).toBeUndefined();
	});

	test("a non-URL route is shown as given", () => {
		expect(route_of("/relative/path")).toBe("/relative/path");
		expect(route_of(null)).toBeUndefined();
	});

	test("minute labels switch to days for long windows", () => {
		const t = Date.UTC(2026, 11, 4, 9, 5);
		expect(minute_label(60 * 60 * 1000)(t)).toBe("09:05");
		expect(minute_label(7 * 24 * 60 * 60 * 1000)(t)).toBe("4 dec");
		// A 7-day window whose data sits within hours still names the day.
		expect(minute_label(60 * 60 * 1000, 7 * 24 * 60 * 60 * 1000)(t)).toBe("4 dec, 09:05");
		expect(minute_label(60 * 60 * 1000, 24 * 60 * 60 * 1000)(t)).toBe("09:05");
	});
});

describe("read failures", () => {
	test("503 / pulse_unreachable is the offline state", () => {
		expect(classify_read_error({ message: "x", status_code: 503 }, "t")).toEqual({ kind: "unreachable" });
		expect(classify_read_error({ message: "x", code: "pulse_unreachable" }, "t")).toEqual({ kind: "unreachable" });
	});

	test("an empty body against a union schema (/errors) is no data too", () => {
		const parsed = PulseErrorsResultSchema.safeParse(undefined);
		if (parsed.success) throw new Error("expected the empty body to fail");
		expect(classify_read_error({ message: parsed.error.message }, "t")).toEqual({ kind: "empty" });
		// A union whose branch failed on a real field is contract drift, not "no data".
		const drift = PulseErrorsResultSchema.safeParse({ issues: [{ fingerprint: 1 }] });
		if (drift.success) throw new Error("expected drift to fail");
		expect(classify_read_error({ message: drift.error.message }, "t").kind).toBe("failed");
	});

	test("an empty body (no HTTP status, the root-level received-undefined issue) is no data, not an error", () => {
		const zod_dump = '[ { "code": "invalid_type", "expected": "object", "received": "undefined", "path": [] } ]';
		expect(classify_read_error({ message: zod_dump }, "t")).toEqual({ kind: "empty" });
	});

	test("a non-empty body that fails the schema is contract drift: failed, never empty", () => {
		const wrong_field = JSON.stringify([
			{ code: "invalid_type", expected: "number", received: "string", path: ["pageviews"], message: "Expected number" },
		]);
		expect(classify_read_error({ message: wrong_field }, "couldn't read the summary from pulse")).toEqual({
			kind: "failed",
			error: { title: "couldn't read the summary from pulse", status: undefined, detail: wrong_field },
		});
		const wrong_root = JSON.stringify([{ code: "invalid_type", expected: "object", received: "string", path: [] }]);
		expect(classify_read_error({ message: wrong_root }, "t").kind).toBe("failed");
		expect(classify_read_error({ message: "Unexpected token < in JSON" }, "t").kind).toBe("failed");
	});

	test("an upstream error keeps its status and raw detail for the collapsed details", () => {
		expect(
			classify_read_error({ message: "Internal error", status_code: 500 }, "couldn't read errors from pulse"),
		).toEqual({
			kind: "failed",
			error: { title: "couldn't read errors from pulse", status: 500, detail: "Internal error" },
		});
	});
});
