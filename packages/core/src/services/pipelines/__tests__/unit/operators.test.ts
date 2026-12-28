import { describe, expect, test } from "bun:test";
import { is_operator, parse_operator_ids } from "../../operators";

describe("operator list", () => {
	test("is comma separated, ignoring blanks", () => {
		expect([...parse_operator_ids(" user_a, ,user_b,")]).toEqual(["user_a", "user_b"]);
		expect(is_operator(parse_operator_ids("user_a"), "user_a")).toBe(true);
	});

	test("admits nobody when unset or empty", () => {
		for (const raw of [undefined, null, "", " , "]) {
			expect(is_operator(parse_operator_ids(raw), "user_a")).toBe(false);
			expect(is_operator(parse_operator_ids(raw), "")).toBe(false);
		}
	});
});
