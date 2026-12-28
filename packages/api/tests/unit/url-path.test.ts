import { describe, expect, test } from "bun:test";
import { url_path } from "../../src/url-path";

describe("url_path", () => {
	test("encodes each interpolated value as one segment", () => {
		expect(url_path`/packages/${"@scope/name"}/runs`).toBe("/packages/%40scope%2Fname/runs");
		expect(url_path`/installations/${42}`).toBe("/installations/42");
	});
});
