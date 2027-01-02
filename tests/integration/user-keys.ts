import { z } from "zod";
import { createUserSessionCookie } from "../shared/test-utils";
import { TEST_BASE_URL } from "./setup";

const created_key = z.object({ key: z.object({ raw_key: z.string() }) });

/**
 * Mint a key as the signed-in test user. The shared client's `devpad` key may
 * only create `devpad` keys, so suites needing another type start here.
 */
export const mint_key_as_user = async (
	scope: "devpad" | "blog" | "media" | "pulse" | "all",
	project_id?: string,
): Promise<string> => {
	const response = await fetch(`${TEST_BASE_URL}/keys`, {
		method: "POST",
		headers: { Cookie: await createUserSessionCookie(), "Content-Type": "application/json" },
		body: JSON.stringify({ name: `test-${scope}`, scope, project_id }),
	});
	if (!response.ok) throw new Error(`mint ${scope} key failed: ${String(response.status)}`);
	const body: unknown = await response.json();
	return created_key.parse(body).key.raw_key;
};
