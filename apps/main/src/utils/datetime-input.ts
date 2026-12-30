const pad = (n: number, width = 2): string => String(n).padStart(width, "0");

/** A stored timestamp as a `datetime-local` value (local wall clock), `""` when absent or unreadable. */
export function to_local_input(stored: string | null): string {
	if (!stored) return "";
	const date = new Date(stored);
	if (Number.isNaN(date.getTime())) return "";
	const day = `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
	return `${day}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** What to save for a `datetime-local` value: the original string if untouched, else a UTC ISO string. */
export function from_local_input(value: string, original: string | null): string | null {
	if (value === to_local_input(original)) return original;
	if (value === "") return null;
	const date = new Date(value);
	return Number.isNaN(date.getTime()) ? original : date.toISOString();
}
