import { describe, expect, test } from "bun:test";
import { setupIntegration } from "../shared/base-integration-test";
import { TEST_USER_ID } from "./setup";

const t = setupIntegration();

const long = Array.from({ length: 34 }, (_, i) => `w${String(i)}`).join(" ");
const message = "summary is 34 words; the limit is 20. Put the detail in description.";

describe("summary word limit over HTTP", () => {
	test("PATCH /tasks answers 400 with the readable message", async () => {
		const result = await t.client.tasks.upsert({ title: "long summary", summary: long, owner_id: TEST_USER_ID });
		expect(result).toMatchObject({ ok: false, error: { message, status_code: 400 } });
	});

	test("apply answers 400 with the readable message", async () => {
		const result = await t.client.tasks.apply({
			idempotency_key: `summary-limit-${String(Date.now())}`,
			ops: [{ op: "create", data: { owner_id: TEST_USER_ID, title: "long summary", summary: long } }],
		});
		expect(result).toMatchObject({ ok: false, error: { message, status_code: 400 } });
	});
});
