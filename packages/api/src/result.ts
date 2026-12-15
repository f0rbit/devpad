import { err, ok, type Result } from "@f0rbit/corpus";

export type ApiResultError = {
	message: string;
	code?: string;
	status_code?: number;
	/** The server's parsed JSON error body, when it sent one (typed envelopes like `repo_not_installed`). */
	details?: Record<string, unknown>;
};

export type ApiResult<T> = Result<T, ApiResultError>;

// HTTP client errors (from `fetch`, third-party SDKs, etc.) aren't typed --
// narrow structurally instead of trusting a shape via `any`/`as`.
const field_of = (value: unknown, key: string): unknown => {
	if (typeof value !== "object" || value === null) return undefined;
	const field: unknown = Reflect.get(value, key);
	return field;
};

const string_field = (value: unknown, key: string): string | undefined => {
	const field = field_of(value, key);
	return typeof field === "string" ? field : undefined;
};

const number_field = (value: unknown, key: string): number | undefined => {
	const field = field_of(value, key);
	return typeof field === "number" ? field : undefined;
};

const is_record = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const record_field = (value: unknown, key: string): Record<string, unknown> | undefined => {
	const field = field_of(value, key);
	return is_record(field) ? field : undefined;
};

export function wrap<T>(fn: () => Promise<T>): Promise<ApiResult<T>> {
	return fn()
		.then((data) => ok(data))
		.catch((error: unknown) =>
			err({
				message: error instanceof Error ? error.message : "Unknown error",
				code: string_field(error, "code"),
				status_code: number_field(error, "statusCode") ?? number_field(error, "status_code"),
				details: record_field(error, "details"),
			}),
		);
}

export { ok, err, type Result };
