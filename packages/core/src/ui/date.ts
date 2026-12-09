const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"] as const;

/** Lowercase short month: "dec". */
export function format_month(date: Date): string {
	return MONTHS[date.getMonth()] ?? "";
}

/** The house date: "7 dec 2026". Local time, lowercase month. */
export function format_date(date: Date): string {
	return `${String(date.getDate())} ${format_month(date)} ${String(date.getFullYear())}`;
}

/** The house date without the year when it is the current one: "7 dec", else "7 dec 2025". */
export function format_short_date(date: Date, now: Date = new Date()): string {
	if (date.getFullYear() !== now.getFullYear()) return format_date(date);
	return `${String(date.getDate())} ${format_month(date)}`;
}
