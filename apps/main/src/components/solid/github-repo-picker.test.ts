import { describe, expect, test } from "bun:test";
import { repo_of_url } from "@/utils/github-repo";

describe("repo_of_url", () => {
	test("reads owner/repo from the end of a github url", () => {
		expect(repo_of_url("https://github.com/f0rbit/chamber")).toBe("f0rbit/chamber");
		expect(repo_of_url("https://github.com/f0rbit/chamber/")).toBe("f0rbit/chamber");
	});

	test("returns null for empty and bare urls", () => {
		expect(repo_of_url(null)).toBeNull();
		expect(repo_of_url("")).toBeNull();
		expect(repo_of_url("https://github.com")).toBeNull();
	});
});
