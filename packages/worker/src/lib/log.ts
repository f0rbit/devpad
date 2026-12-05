/**
 * Server-side pulse logger for the devpad worker.
 *
 * Mirrors `apps/main/src/lib/pulse.ts`'s `log` namespace so route handlers
 * call the same surface on both sides of the wire. Set as a request-scoped
 * context variable (`c.set("log", make_log(pulse))`) by the pulse middleware.
 * Falls back to `noop_log` when pulse isn't configured so routes never have
 * to null-check.
 *
 *   const log = c.get("log");
 *   log.info("user signed in", { user_id });
 *   log.error("payment failed", err, { order_id });   // err optional
 *   const span = log.span("github_scan"); ...; span.end({ items });
 */

import type { Pulse, LogLevel as PulseLogLevel } from "@f0rbit/pulse-client";
import { startSpan, type Span } from "@f0rbit/pulse-client/spans";
import { is_record } from "./is-record";

const PULSE_LEVEL = {
	raw: "debug",
	debug: "debug",
	info: "info",
	notice: "info",
	warning: "warn",
} as const satisfies Record<string, PulseLogLevel>;

type DevpadLogLevel = keyof typeof PULSE_LEVEL;

const isError = (x: unknown): x is Error => x instanceof Error || (typeof x === "object" && x !== null && "stack" in x);

/**
 * Wire-copy text cap. Drizzle/SQLite failures embed the FULL SQL text plus
 * every bound param in `message`/`stack` (~5 KB for one query over ~100 task
 * ids) — an untruncated capture 413s at pulse's 8 KB per-POST cap AND leaks
 * row ids into telemetry. Only the captured copy is truncated; the original
 * error the caller receives/logged stays intact.
 */
const EXCEPTION_TEXT_LIMIT = 1024;

const truncate_text = (text: string): string =>
	text.length <= EXCEPTION_TEXT_LIMIT
		? text
		: `${text.slice(0, EXCEPTION_TEXT_LIMIT)}…[+${String(text.length - EXCEPTION_TEXT_LIMIT)} chars]`;

const wire_error = (error: Error): Error => {
	const copy = new Error(truncate_text(error.message), { cause: error.cause });
	copy.name = error.name;
	copy.stack = error.stack === undefined ? undefined : truncate_text(error.stack);
	return copy;
};

const emit_error =
	(pulse: Pulse, level: Extract<PulseLogLevel, "error" | "critical">) =>
	(message: string, err_or_attrs?: unknown, attrs?: Record<string, unknown>): void => {
		// The captured copy is the truncated one; a non-Error object with a
		// `stack` field passes through untouched (captureError handles it).
		const captured = err_or_attrs instanceof Error ? wire_error(err_or_attrs) : err_or_attrs;
		if (isError(captured)) {
			pulse.captureError(captured, { message, level, ...attrs });
			return;
		}
		pulse.log(level, message, is_record(err_or_attrs) ? err_or_attrs : undefined);
	};

export type PulseLog = {
	raw(msg: string, attrs?: Record<string, unknown>): void;
	debug(msg: string, attrs?: Record<string, unknown>): void;
	info(msg: string, attrs?: Record<string, unknown>): void;
	notice(msg: string, attrs?: Record<string, unknown>): void;
	warning(msg: string, attrs?: Record<string, unknown>): void;
	/** `log.error(msg, err?, attrs?)` — Error promotes to a captured exception. */
	error(msg: string, err_or_attrs?: unknown, attrs?: Record<string, unknown>): void;
	/** `log.critical(msg, err?, attrs?)` — same shape, higher severity. */
	critical(msg: string, err_or_attrs?: unknown, attrs?: Record<string, unknown>): void;
	span(name: string): Span;
	trace(name: string, attrs?: Record<string, unknown>): void;
	flush(): Promise<void>;
};

const NOOP_SPAN: Span = { end: () => {} };

/** No-op logger for when pulse isn't configured (env vars unset). */
export const noop_log: PulseLog = {
	raw: () => {},
	debug: () => {},
	info: () => {},
	notice: () => {},
	warning: () => {},
	error: () => {},
	critical: () => {},
	span: () => NOOP_SPAN,
	trace: () => {},
	flush: async () => {},
};

const emit_level = (pulse: Pulse, level: DevpadLogLevel) => (msg: string, attrs?: Record<string, unknown>) => {
	pulse.log(PULSE_LEVEL[level], msg, attrs);
};

/** Build a `PulseLog` bound to a specific pulse instance. */
export const make_log = (pulse: Pulse): PulseLog => ({
	raw: emit_level(pulse, "raw"),
	debug: emit_level(pulse, "debug"),
	info: emit_level(pulse, "info"),
	notice: emit_level(pulse, "notice"),
	warning: emit_level(pulse, "warning"),
	error: emit_error(pulse, "error"),
	critical: emit_error(pulse, "critical"),
	span: (name: string) => startSpan({ pulse, name }),
	trace: (name: string, attrs?: Record<string, unknown>) => {
		startSpan({ pulse, name }).end(attrs);
	},
	flush: async () => {
		await pulse.flush();
	},
});
