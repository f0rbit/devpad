/**
 * A populated pulse upstream for the render crawl and the census: realistic
 * read bodies for ONE seeded project, so the pulse tabs render (and get shot)
 * with data. Every other project keeps the harness default — an empty 204 —
 * so the empty states are covered too.
 *
 * Each body is parsed through the real `@devpad/schema/pulse` schemas at
 * module load: a fixture that drifts from the contract fails the boot, never
 * renders a silently-wrong page.
 */
import {
	PulseErrorsResultSchema,
	PulseLatencyResultSchema,
	PulseLogsResultSchema,
	PulseSummarySchema,
	type PulseEventRow,
} from "@devpad/schema/pulse";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
/** Anchored at module load (seed time), like the pipelines fixture's window-relative runs. */
const NOW = Date.now();

const iso_day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

const row = (id: number, over: Partial<PulseEventRow>): PulseEventRow => ({
	id,
	project_id: "",
	name: "log",
	ts: NOW - id * HOUR,
	session_id: `sess_${String(id)}`,
	url: "https://app.example.test/dashboard",
	referrer: null,
	user_agent: "Mozilla/5.0",
	country: "AU",
	level: "info",
	release: "v2.6.24",
	error_fingerprint: null,
	properties: null,
	...over,
});

const PAGEVIEWS = [412, 388, 455, 501, 476, 530, 562];
const ERRORS = [3, 1, 4, 2, 6, 2, 1];

const summary = (scale: number) =>
	PulseSummarySchema.parse({
		pageviews: Math.round(PAGEVIEWS.reduce((a, b) => a + b, 0) * scale),
		sessions: Math.round(1204 * scale),
		events_total: Math.round(5310 * scale),
		errors: Math.round(ERRORS.reduce((a, b) => a + b, 0) * scale),
		request_count: Math.round(18_420 * scale),
		p95_latency_ms: Math.round(184 / scale),
		by_day: PAGEVIEWS.map((pageviews, i) => ({
			date: iso_day(NOW - (PAGEVIEWS.length - 1 - i) * DAY),
			pageviews: Math.round(pageviews * scale),
			sessions: Math.round(pageviews * 0.4 * scale),
			errors: ERRORS[i] ?? 0,
		})),
	});

const STACK = [
	"TypeError: Cannot read properties of undefined (reading 'id')",
	"    at render_card (src/components/project-card.tsx:88:21)",
	"    at ProjectList (src/components/project-list.tsx:41:9)",
	"    at renderWithHooks (node_modules/solid-js/dist/solid.js:1610:12)",
].join("\n");

const errors = PulseErrorsResultSchema.parse({
	issues: [
		{
			fingerprint: "fp_card_undefined",
			count: 14,
			first_seen: NOW - 6 * DAY,
			last_seen: NOW - 2 * HOUR,
			sample: row(101, {
				name: "error",
				level: "error",
				error_fingerprint: "fp_card_undefined",
				url: "https://app.example.test/project/devpad",
				properties: {
					"exception.type": "TypeError",
					"exception.message": "Cannot read properties of undefined (reading 'id')",
					exception: { stacktrace: STACK },
				},
			}),
		},
		{
			fingerprint: "fp_fetch_timeout",
			count: 5,
			first_seen: NOW - 3 * DAY,
			last_seen: NOW - 9 * HOUR,
			sample: row(102, {
				name: "error",
				level: "warn",
				error_fingerprint: "fp_fetch_timeout",
				url: "https://app.example.test/api/v1/tasks",
				properties: {
					"exception.type": "TimeoutError",
					"exception.message": "upstream fetch timed out after 10000ms",
				},
			}),
		},
	],
});

const LOG_LINES: ReadonlyArray<[string, string]> = [
	["info", "deploy v2.6.24 finished in 41s"],
	["warn", "slow query: tasks.list took 812ms"],
	["info", "cron: media sync processed 12 repos"],
	["error", "webhook delivery failed: 502 from discord"],
	["debug", "cache miss for project_graph devpad"],
	["info", "session refreshed for user"],
];

const logs = PulseLogsResultSchema.parse({
	logs: LOG_LINES.map(([level, message], i) =>
		row(200 + i, { ts: NOW - (i + 1) * 47 * 60 * 1000, level, properties: { message, route: "/api/v1/tasks" } }),
	),
});

/** Latency spread over the 7-day window so the axis reads in days. */
const LATENCY_BUCKETS = 42;
const latency = PulseLatencyResultSchema.parse({
	percentiles: { "50": 62, "95": 184, "99": 341 },
	by_minute: Array.from({ length: LATENCY_BUCKETS }, (_, i) => {
		const wave = Math.sin(i / 4);
		return {
			ts: NOW - (LATENCY_BUCKETS - i) * 4 * HOUR,
			p50: Math.round(60 + wave * 8),
			p95: Math.round(180 + wave * 30 + (i % 9 === 0 ? 60 : 0)),
			p99: Math.round(330 + wave * 50 + (i % 9 === 0 ? 140 : 0)),
		};
	}),
});

const SUBSCRIPTIONS = [
	{
		id: "sub_errors",
		name: "errors to #alerts",
		channel: { kind: "discord", webhook_url: "https://discord.test.invalid/api/webhooks/1/a" },
		filter: { min_level: "error" },
		cooldown_seconds: 300,
	},
	{
		id: "sub_all",
		name: "everything to #firehose",
		channel: { kind: "discord", webhook_url: "https://discord.test.invalid/api/webhooks/2/b" },
		filter: {},
		cooldown_seconds: 60,
	},
];

const json = (body: unknown): Response => Response.json(body);

/** A `from`/`to` read is the overview's previous window: a slightly smaller one so deltas show. */
const is_previous_window = (url: URL): boolean => url.searchParams.has("from") && url.searchParams.has("to");

/**
 * The pulse upstream's answer for `request`: populated bodies for
 * `populated_project_id`, an empty 204 for everyone else (the harness default).
 */
export const pulse_upstream = (request: Request, populated_project_id: string): Response => {
	const url = new URL(request.url);
	const project_id = url.pathname.split("/").at(-1) ?? "";
	const for_project = (id: string) => id === populated_project_id;

	if (request.method !== "GET") return new Response(null, { status: 204 });
	if (url.pathname.startsWith("/admin/")) {
		if (!for_project(url.searchParams.get("project_id") ?? "")) return new Response(null, { status: 204 });
		return json(url.pathname === "/admin/subs" ? SUBSCRIPTIONS : []);
	}
	if (!for_project(project_id)) return new Response(null, { status: 204 });
	if (url.pathname.startsWith("/summary/")) return json(summary(is_previous_window(url) ? 0.86 : 1));
	if (url.pathname.startsWith("/errors/")) return json(errors);
	if (url.pathname.startsWith("/logs/")) return json(logs);
	if (url.pathname.startsWith("/latency/")) return json(latency);
	return new Response(null, { status: 204 });
};
