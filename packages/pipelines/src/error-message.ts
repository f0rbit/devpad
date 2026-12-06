/**
 * Render an error with its `cause` chain. drizzle (>= 0.44) wraps every
 * driver failure in a `DrizzleQueryError` whose own message is only
 * "Failed query: <sql> params: ..." — the D1/SQLite reason (e.g.
 * `FOREIGN KEY constraint failed`) lives on `.cause`, so `String(e)` drops
 * exactly the part an operator needs. Bounded depth guards cyclic causes.
 */
const MAX_CAUSE_DEPTH = 5;

const describe_one = (value: unknown): string => {
	if (value instanceof Error) return value.message;
	if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return String(value);
	return "non-Error value";
};

export const error_message_with_causes = (e: unknown): string => {
	const parts: string[] = [];
	let current: unknown = e;
	for (let depth = 0; depth < MAX_CAUSE_DEPTH && current !== undefined && current !== null; depth++) {
		parts.push(describe_one(current));
		current = current instanceof Error ? current.cause : undefined;
	}
	return parts.join(" | caused by: ");
};
