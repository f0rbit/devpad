import { describe, expect, test } from "bun:test";
import { payload_time } from "../github-inbound.js";

// Temporary scratch file — deleted by the reviewer (rm is not in this
// agent's allowed command list).
describe("payload_time (replay window extraction)", () => {
	test("picks issue.updated_at in the plan's listed order", () => {
		expect(payload_time({ issue: { updated_at: "2025-01-01T00:00:00Z" } })).toBe("2025-01-01T00:00:00Z");
		expect(payload_time({ release: { published_at: "2026-12-01T00:00:00Z" } })).toBe("2026-12-01T00:00:00Z");
		expect(payload_time({ pull_request: { merged_at: "2026-12-02T00:00:00Z" } })).toBe("2026-12-02T00:00:00Z");
		expect(payload_time({ repository: { updated_at: "2026-12-03T00:00:00Z" } })).toBe("2026-12-03T00:00:00Z");
		expect(payload_time({ installation: { updated_at: "2026-12-04T00:00:00Z" } })).toBe("2026-12-04T00:00:00Z");
	});

	test("returns null for payloads with no timestamps and tolerates partial envelopes", () => {
		expect(payload_time({ installation: { id: 1 }, issue: { number: 1 } })).toBeNull();
		expect(payload_time({})).toBeNull();
	});

	test("an old payload is older than the 30-day window", () => {
		const at = payload_time({ issue: { updated_at: "2025-01-01T00:00:00Z" } }) ?? "";
		expect(Date.parse(at)).toBeLessThan(Date.now() - 30 * 24 * 60 * 60 * 1000);
	});
});
