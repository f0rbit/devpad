/**
 * Template tag for request paths: every interpolated value stays one path
 * segment, whatever it contains. `.` and `..` cannot be encoded — URL
 * parsing resolves them — so they are refused (the caller's `wrap` turns
 * the throw into an error result).
 */
export const url_path = (strings: TemplateStringsArray, ...values: ReadonlyArray<string | number>): string =>
	values.reduce<string>(
		(path, value, index) => `${path}${encode_segment(String(value))}${strings[index + 1] ?? ""}`,
		strings[0] ?? "",
	);

const encode_segment = (value: string): string => {
	if (value === "." || value === "..") throw new Error(`invalid path segment: "${value}"`);
	return encodeURIComponent(value);
};
