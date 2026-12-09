/**
 * Pure view-model for the pulse tabs and the project pulse widget: URL state,
 * `by_day` → MiniChart series, KPI deltas, and the defensive reads of the
 * free-form `EventRow.properties` bag. No DOM, no solid — unit-tested directly.
 */
import type { PulseErrorIssue, PulseEventRow, PulseLatencyResult, PulseSummary, PulseSummaryByDay } from "@devpad/api";
import { pulseSummaryHasData } from "@devpad/api";
import { try_catch } from "@f0rbit/corpus";
import type { MiniChartSeries } from "@f0rbit/ui";
import { z } from "zod";

export const PULSE_TABS = ["overview", "errors", "logs", "requests", "subscriptions"] as const;
export type PulseTab = (typeof PULSE_TABS)[number];

export const PULSE_RANGES = ["24h", "7d", "30d"] as const;
export type PulseRange = (typeof PULSE_RANGES)[number];

export const DEFAULT_RANGE: PulseRange = "7d";

export const RANGE_MS: Record<PulseRange, number> = {
	"24h": 24 * 60 * 60 * 1000,
	"7d": 7 * 24 * 60 * 60 * 1000,
	"30d": 30 * 24 * 60 * 60 * 1000,
};

export const RANGE_LABEL: Record<PulseRange, string> = {
	"24h": "last 24 hours",
	"7d": "last 7 days",
	"30d": "last 30 days",
};

export const parse_tab = (value: string | null): PulseTab => PULSE_TABS.find((tab) => tab === value) ?? "overview";

export const parse_range = (value: string | null): PulseRange =>
	PULSE_RANGES.find((range) => range === value) ?? DEFAULT_RANGE;

/** Deep link for a tab/range pair; defaults are omitted so the canonical URL stays bare. */
export const pulse_href = (project_slug: string, tab: PulseTab, range: PulseRange): string => {
	const params = new URLSearchParams();
	if (tab !== "overview") params.set("tab", tab);
	if (range !== DEFAULT_RANGE) params.set("range", range);
	const query = params.toString();
	return `/project/${project_slug}/pulse${query ? `?${query}` : ""}`;
};

/** The window immediately before the current one, for KPI deltas. */
export const previous_window = (range: PulseRange, now: number): { from: number; to: number } => {
	const span = RANGE_MS[range];
	return { from: now - 2 * span, to: now - span };
};

/** `by_day.date` is a UTC calendar day ("2026-12-01"); anything unparseable is dropped, never plotted at 0. */
export const day_ms = (date: string): number | null => {
	const ms = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(date) ? `${date}T00:00:00Z` : date);
	return Number.isFinite(ms) ? ms : null;
};

type DayKey = "pageviews" | "sessions" | "errors";

const day_points = (by_day: readonly PulseSummaryByDay[], key: DayKey) =>
	by_day.flatMap((day) => {
		const x = day_ms(day.date);
		return x === null ? [] : [{ x, y: day[key] }];
	});

/**
 * Overview chart: pageviews on the main band and errors as a stacked sub band
 * (own scale, shared x axis and hover). `by_day` carries no per-day request
 * count, so pageviews is the traffic series.
 */
export const overview_series = (by_day: readonly PulseSummaryByDay[]): MiniChartSeries[] => [
	{ id: "pageviews", label: "pageviews", points: day_points(by_day, "pageviews") },
	{ id: "errors", label: "errors", points: day_points(by_day, "errors"), band: "sub", tone: "error" },
];

export const widget_series = (by_day: readonly PulseSummaryByDay[]): MiniChartSeries[] => [
	{ id: "pageviews", label: "pageviews", points: day_points(by_day, "pageviews") },
];

const PERCENTILES = ["p50", "p95", "p99"] as const;

/** Latency over time, one series per percentile; null buckets are gaps, not zeros. */
export const latency_series = (latency: PulseLatencyResult | null): MiniChartSeries[] => {
	const buckets = latency?.by_minute ?? [];
	return PERCENTILES.map((key) => ({
		id: key,
		label: key,
		points: buckets.flatMap((bucket) => {
			const y = bucket[key];
			return typeof y === "number" ? [{ x: bucket.ts, y }] : [];
		}),
	}));
};

export type DeltaTone = "success" | "error" | "neutral";
export type Delta = { text: string; tone: DeltaTone };
/** `up`: a rise is good (traffic). `down`: a rise is bad (errors, latency). */
export type Better = "up" | "down";
export type DeltaUnit = "percent" | "count" | "ms";

const signed = (value: number, suffix: string): string => {
	const rounded = Math.round(value);
	if (rounded === 0) return `±0${suffix}`;
	return `${rounded > 0 ? "+" : "−"}${Math.abs(rounded).toLocaleString("en-US")}${suffix}`;
};

/**
 * The change from the previous window, toned by direction: a worse p95 is red
 * even though the number went up. `null` (no delta shown) when either side is
 * missing. A percent change against a zero baseline falls back to an absolute
 * count rather than an infinite percentage.
 */
export const delta = (
	current: number | null | undefined,
	previous: number | null | undefined,
	unit: DeltaUnit,
	better: Better,
): Delta | null => {
	if (typeof current !== "number" || typeof previous !== "number") return null;
	const change = current - previous;
	const tone: DeltaTone = Math.round(change) === 0 ? "neutral" : change > 0 === (better === "up") ? "success" : "error";
	if (unit === "ms") return { text: signed(change, "ms"), tone };
	if (unit === "count" || previous === 0) return { text: signed(change, ""), tone };
	return { text: signed((change / previous) * 100, "%"), tone };
};

export type Kpi = { id: string; label: string; value: string; delta: Delta | null };

const count = (n: number): string => n.toLocaleString("en-US");
const ms = (n: number | null): string => (n === null ? "—" : `${count(Math.round(n))} ms`);

/**
 * The KPI strip. `previous` is the prior window's summary; with no previous
 * data at all every delta is omitted rather than shown against zero.
 */
export const summary_kpis = (summary: PulseSummary, previous: PulseSummary | null): Kpi[] => {
	const prev = pulseSummaryHasData(previous) ? previous : null;
	return [
		{
			id: "pageviews",
			label: "pageviews",
			value: count(summary.pageviews),
			delta: delta(summary.pageviews, prev?.pageviews, "percent", "up"),
		},
		{
			id: "sessions",
			label: "sessions",
			value: count(summary.sessions),
			delta: delta(summary.sessions, prev?.sessions, "percent", "up"),
		},
		{
			id: "events",
			label: "events",
			value: count(summary.events_total),
			delta: delta(summary.events_total, prev?.events_total, "percent", "up"),
		},
		{
			id: "requests",
			label: "requests",
			value: count(summary.request_count),
			delta: delta(summary.request_count, prev?.request_count, "percent", "up"),
		},
		{
			id: "errors",
			label: "errors",
			value: count(summary.errors),
			delta: delta(summary.errors, prev?.errors, "count", "down"),
		},
		{
			id: "p95",
			label: "p95 latency",
			value: ms(summary.p95_latency_ms),
			delta: delta(summary.p95_latency_ms, prev?.p95_latency_ms, "ms", "down"),
		},
	];
};

export type LevelVariant = "error" | "warning" | "info" | "default";

export const level_variant = (level: string | null | undefined): LevelVariant => {
	switch ((level ?? "").toLowerCase()) {
		case "fatal":
		case "critical":
		case "error":
			return "error";
		case "warn":
		case "warning":
			return "warning";
		case "info":
			return "info";
		default:
			return "default";
	}
};

type Properties = Record<string, unknown> | null;

const string_prop = (properties: Properties, key: string): string | undefined => {
	const value = properties?.[key];
	return typeof value === "string" && value.length > 0 ? value : undefined;
};

const nested_string = (properties: Properties, outer: string, inner: string): string | undefined => {
	const value = properties?.[outer];
	if (typeof value !== "object" || value === null) return undefined;
	const nested: unknown = Reflect.get(value, inner);
	return typeof nested === "string" && nested.length > 0 ? nested : undefined;
};

/** A route-ish label for a row: the path of the event URL, else the raw value. */
export const route_of = (url: string | null): string | undefined => {
	if (!url) return undefined;
	const parsed = URL.canParse(url) ? new URL(url) : null;
	return parsed ? `${parsed.pathname}${parsed.search}` : url;
};

export type EventView = {
	/** Short type chip: `exception.type` for errors, the level for logs. */
	chip: string;
	variant: LevelVariant;
	message: string;
	route: string | undefined;
	version: string | undefined;
	/** What expanding the row shows: a stack trace, or the event payload. */
	detail: { label: string; code: string } | undefined;
};

const payload_of = (properties: Properties): { label: string; code: string } | undefined =>
	properties && Object.keys(properties).length > 0
		? { label: "payload", code: JSON.stringify(properties, null, 2) }
		: undefined;

/**
 * `properties` is free-form JSON reported by whatever emitted the event. The
 * keys read here are the conventions pulse's own channel formatter uses:
 * flat `exception.message` / `exception.type` and a nested `exception.stacktrace`.
 */
export const error_view = (issue: PulseErrorIssue): EventView => {
	const { properties } = issue.sample;
	const type = string_prop(properties, "exception.type");
	const stack = nested_string(properties, "exception", "stacktrace");
	return {
		chip: type ?? issue.sample.level ?? "error",
		variant: level_variant(issue.sample.level ?? "error"),
		message: string_prop(properties, "exception.message") ?? type ?? "(no message)",
		route: route_of(issue.sample.url),
		version: issue.sample.release ?? undefined,
		detail: stack ? { label: "stack trace", code: stack } : payload_of(properties),
	};
};

/** Logs carry their text in `properties.message` (pulse's `name=log` convention). */
export const log_view = (log: PulseEventRow): EventView => ({
	chip: log.level ?? "info",
	variant: level_variant(log.level),
	message: string_prop(log.properties, "message") ?? `log #${String(log.id)}`,
	route: route_of(log.url),
	version: log.release ?? undefined,
	detail: payload_of(log.properties),
});

/** "/project/:id · v2.6.24" — whichever parts exist. */
export const event_meta = (view: Pick<EventView, "route" | "version">): string =>
	[view.route, view.version].filter((part): part is string => Boolean(part)).join(" · ");

const MULTI_DAY_MS = 36 * 60 * 60 * 1000;

/**
 * x-axis/readout label for minute buckets. Data spanning days → the day
 * ("4 dec"); a multi-day window whose data sits within a day → day and time
 * ("4 dec, 09:05") so the axis still says which day; otherwise the time.
 */
export const minute_label =
	(span_ms: number, window_ms = 0) =>
	(ms_value: number): string => {
		const date = new Date(ms_value);
		const day = `${String(date.getUTCDate())} ${date.toLocaleString("en-US", { month: "short", timeZone: "UTC" }).toLowerCase()}`;
		const time = `${String(date.getUTCHours()).padStart(2, "0")}:${String(date.getUTCMinutes()).padStart(2, "0")}`;
		if (span_ms > MULTI_DAY_MS) return day;
		if (window_ms > MULTI_DAY_MS) return `${day}, ${time}`;
		return time;
	};

/** A failed pulse read the UI shows: a short title, the HTTP status when there was one, and the raw detail (collapsed). */
export type PulseReadError = { title: string; status?: number; detail: string };

type ZodIssueDump = {
	code: string;
	path: unknown[];
	received?: string;
	unionErrors?: { issues: ZodIssueDump[] }[];
};

const zod_issue: z.ZodType<ZodIssueDump> = z.lazy(() =>
	z.object({
		code: z.string(),
		path: z.array(z.unknown()),
		received: z.string().optional(),
		unionErrors: z.array(z.object({ issues: z.array(zod_issue) })).optional(),
	}),
);
const zod_issues = z.array(zod_issue);

/** One root-level "received undefined" — or a union (`/errors`) whose every branch failed only that way. */
const is_undefined_root = (issues: readonly ZodIssueDump[]): boolean => {
	if (issues.length !== 1) return false;
	const [issue] = issues;
	if (issue.path.length > 0) return false;
	if (issue.code === "invalid_type") return issue.received === "undefined";
	if (issue.code !== "invalid_union" || !issue.unionErrors?.length) return false;
	return issue.unionErrors.every((branch) => is_undefined_root(branch.issues));
};

/**
 * The client parses an empty body (204, blank, `null`) as `undefined`, so the schema fails with
 * exactly one root-level "received undefined" issue. Anything else — a body that arrived but doesn't
 * match the schema — is contract drift, not "no data".
 */
const parse_json_or_undefined = (text: string): unknown => {
	const parsed = try_catch(
		(): unknown => JSON.parse(text),
		() => undefined,
	);
	return parsed.ok ? parsed.value : undefined;
};

const is_empty_body_failure = (message: string): boolean => {
	const raw: unknown = parse_json_or_undefined(message);
	const parsed = zod_issues.safeParse(raw);
	return parsed.success && is_undefined_root(parsed.data);
};

export type PulseReadOutcome =
	| { kind: "unreachable" }
	/** Empty body only (the 204): the proxy passes it through and the client yields no body, which the
	 * unparsed reads (`subs.list`, `keys.list`) already treat as "nothing yet". A non-empty body that fails
	 * its schema is `failed`, never `empty` — pulse contract drift must be visible. */
	| { kind: "empty" }
	| { kind: "failed"; error: PulseReadError };

/**
 * Classify an `ApiResultError` from a pulse read. A schema-parse failure carries
 * no HTTP status (it never left the client); of those only the empty-body shape
 * is "no data" — the rest fail visibly.
 */
export const classify_read_error = (
	error: { message: string; code?: string; status_code?: number },
	title: string,
): PulseReadOutcome => {
	if (error.code === "pulse_unreachable" || error.status_code === 503) return { kind: "unreachable" };
	if (error.status_code === undefined && is_empty_body_failure(error.message)) return { kind: "empty" };
	return { kind: "failed", error: { title, status: error.status_code, detail: error.message } };
};
