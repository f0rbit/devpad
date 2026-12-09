const SECOND_MS = 1000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

const with_rest = (head: string, rest: number, unit: string): string =>
	rest > 0 ? `${head} ${String(rest)} ${unit}` : head;

/**
 * Format a millisecond duration for reading at a glance: `600000` → "10 min",
 * `5400000` → "1 h 30 min". Null or non-finite → "—" (never "NaN").
 */
export function format_duration(ms: number | null | undefined): string {
	if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return "—";
	if (ms < SECOND_MS) return `${String(Math.round(ms))} ms`;
	if (ms < MINUTE_MS) {
		const seconds = ms / SECOND_MS;
		return `${seconds < 10 ? seconds.toFixed(1).replace(/\.0$/, "") : String(Math.round(seconds))} s`;
	}
	if (ms < HOUR_MS) return `${String(Math.round(ms / MINUTE_MS))} min`;
	if (ms < DAY_MS) {
		const minutes = Math.round(ms / MINUTE_MS);
		return with_rest(`${String(Math.floor(minutes / 60))} h`, minutes % 60, "min");
	}
	const hours = Math.round(ms / HOUR_MS);
	return with_rest(`${String(Math.floor(hours / 24))} d`, hours % 24, "h");
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"] as const;

const pad2 = (n: number): string => String(n).padStart(2, "0");

/** The house date: "7 dec 2026". Local time, lowercase month. */
export function format_date(date: Date): string {
	return `${String(date.getDate())} ${MONTHS[date.getMonth()] ?? ""} ${String(date.getFullYear())}`;
}

/** The house date and time: "7 dec 2026, 20:43". Local time, 24-hour clock. */
export function format_date_time(date: Date): string {
	return `${format_date(date)}, ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/**
 * Format a date as relative time string (e.g. "2h ago")
 */
export function formatRelativeTime(date: Date): string {
	const now = new Date();
	const diff_ms = now.getTime() - date.getTime();
	const diff_sec = diff_ms / 1000;
	const diff_min = diff_sec / 60;
	const diff_hour = diff_min / 60;
	const diff_day = diff_hour / 24;

	if (diff_sec < 60) {
		const sec = Math.round(diff_sec);
		return sec === 1 ? "1s ago" : `${String(sec)}s ago`;
	}
	if (diff_min < 60) {
		const min = Math.round(diff_min);
		return min === 1 ? "1m ago" : `${String(min)}m ago`;
	}
	if (diff_hour < 24) {
		const hour = Math.round(diff_hour);
		return hour === 1 ? "1h ago" : `${String(hour)}h ago`;
	}
	if (diff_day < 7) {
		const day = Math.round(diff_day);
		return day === 1 ? "1d ago" : `${String(day)}d ago`;
	}

	const week = Math.round(diff_day / 7);
	return week === 1 ? "1w ago" : `${String(week)}w ago`;
}
