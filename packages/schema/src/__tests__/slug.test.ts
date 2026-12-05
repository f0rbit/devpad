import { describe, expect, it } from "bun:test";
import { slugify } from "../slug.js";
import { upsert_project, upsert_project_input } from "../validation.js";

describe("slugify", () => {
	it("lowercases and separates words with single hyphens", () => {
		expect(slugify("My Cool Project!")).toBe("my-cool-project");
	});

	it("collapses runs of non-alphanumerics into one hyphen and trims the ends", () => {
		expect(slugify("  a -- b  ")).toBe("a-b");
		expect(slugify("a_b.c")).toBe("a-b-c");
	});

	it("keeps digits", () => {
		expect(slugify("v2 beta 3")).toBe("v2-beta-3");
	});

	it("falls back when nothing survives", () => {
		expect(slugify("!!!")).toBe("project");
		expect(slugify("")).toBe("project");
	});
});

describe("upsert_project_input", () => {
	it("parses a create with only a name; nullable fields stay omitted", () => {
		const parsed = upsert_project_input.parse({ name: "My Tool" });
		expect(parsed.name).toBe("My Tool");
		expect(parsed.project_id).toBeUndefined();
		expect(parsed.description).toBeUndefined();
		expect(parsed.specification).toBeUndefined();
		expect(parsed.repo_url).toBeUndefined();
		expect(parsed.repo_id).toBeUndefined();
		expect(parsed.icon_url).toBeUndefined();
		expect(parsed.link_url).toBeUndefined();
		expect(parsed.link_text).toBeUndefined();
		expect(parsed.current_version).toBeUndefined();
	});

	it("accepts explicit nulls and an explicit project_id", () => {
		const parsed = upsert_project_input.parse({
			name: "x",
			project_id: "custom-slug",
			description: null,
		});
		expect(parsed.project_id).toBe("custom-slug");
		expect(parsed.description).toBeNull();
	});

	it("keeps the visibility enum", () => {
		const parsed = upsert_project_input.parse({ name: "x", visibility: "PRIVATE" });
		expect(parsed.visibility).toBe("PRIVATE");
	});

	it("is derived from upsert_project (id/force still behave the same; deleted drops its default)", () => {
		const parsed = upsert_project_input.parse({ name: "x", id: "project_abc", force: true });
		expect(parsed.id).toBe("project_abc");
		expect(parsed.force).toBe(true);
		expect(parsed.deleted).toBeUndefined();
		expect(upsert_project_input.parse({ name: "x", deleted: true }).deleted).toBe(true);
	});

	it("does not weaken upsert_project itself", () => {
		expect(upsert_project.safeParse({ name: "x" }).success).toBe(false);
		expect(upsert_project.safeParse({ project_id: "x", name: "x" }).success).toBe(false);
		expect(
			upsert_project.safeParse({
				project_id: "x",
				name: "x",
				description: null,
				specification: null,
				repo_url: null,
				repo_id: null,
				icon_url: null,
				link_url: null,
				link_text: null,
				current_version: null,
			}).success,
		).toBe(true);
	});
});
