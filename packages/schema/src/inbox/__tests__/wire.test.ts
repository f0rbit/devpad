import { describe, expect, it } from "bun:test";
import {
	file_upstream_attached,
	file_upstream_attach_to,
	file_upstream_consumer,
	file_upstream_duplicates,
	file_upstream_error_wire,
	file_upstream_filed,
	file_upstream_filed_unlinked,
	file_upstream_needs_human,
	file_upstream_request,
	file_upstream_response,
} from "../wire.js";

const consumer_task = { task_id: "task_123" };
const consumer_project = { project_id: "project_123" };
const consumer_repo = { repo: "acme/widgets" };

const base_request = {
	target_repo: "f0rbit/depot",
	title: "crash on empty config",
	body: "steps to reproduce…",
	consumer: consumer_task,
};

describe("file_upstream_request", () => {
	it("accepts the minimal body and defaults complete_on to closed", () => {
		const parsed = file_upstream_request.parse(base_request);
		expect(parsed.complete_on).toBe("closed");
		expect(parsed.target_repo).toBe("f0rbit/depot");
	});

	it("accepts every consumer variant", () => {
		for (const consumer of [consumer_task, consumer_project, consumer_repo]) {
			expect(file_upstream_consumer.safeParse(consumer).success).toBe(true);
		}
	});

	it("rejects a consumer with no recognised key", () => {
		expect(file_upstream_consumer.safeParse({}).success).toBe(false);
		expect(file_upstream_consumer.safeParse({ id: "task_1" }).success).toBe(false);
	});

	it("accepts the optional fields", () => {
		const parsed = file_upstream_request.parse({
			...base_request,
			complete_on: "released",
			needs_human: { title: "needs a human", instructions: "do the thing" },
			attach_to: { repo: "f0rbit/depot", number: 7 },
			force_new: true,
		});
		expect(parsed.complete_on).toBe("released");
		expect(parsed.needs_human).toEqual({ title: "needs a human", instructions: "do the thing" });
		expect(parsed.attach_to).toEqual({ repo: "f0rbit/depot", number: 7 });
		expect(parsed.force_new).toBe(true);
	});

	it("strips an autonomy input — autonomy is a server decision, never a caller input (AD-25)", () => {
		const parsed = file_upstream_request.parse({ ...base_request, autonomy: "auto" });
		expect("autonomy" in parsed).toBe(false);
	});

	it("bounds the title at 256 chars (L11)", () => {
		expect(file_upstream_request.safeParse({ ...base_request, title: "x".repeat(256) }).success).toBe(true);
		expect(file_upstream_request.safeParse({ ...base_request, title: "x".repeat(257) }).success).toBe(false);
	});

	it("bounds the body at 60000 chars (L11 — footer budget stays inside GitHub's 65536)", () => {
		expect(file_upstream_request.safeParse({ ...base_request, body: "x".repeat(60000) }).success).toBe(true);
		expect(file_upstream_request.safeParse({ ...base_request, body: "x".repeat(60001) }).success).toBe(false);
	});

	it("bounds needs_human.title at 256 and instructions at 10000 (L11)", () => {
		expect(
			file_upstream_needs_human.safeParse({ title: "x".repeat(256), instructions: "y".repeat(10000) }).success,
		).toBe(true);
		expect(file_upstream_needs_human.safeParse({ title: "x".repeat(257), instructions: "y" }).success).toBe(false);
		expect(file_upstream_needs_human.safeParse({ title: "x", instructions: "y".repeat(10001) }).success).toBe(false);
	});

	it("rejects an invalid target repo", () => {
		expect(file_upstream_request.safeParse({ ...base_request, target_repo: "widgets" }).success).toBe(false);
	});

	it("rejects an empty title", () => {
		expect(file_upstream_request.safeParse({ ...base_request, title: "" }).success).toBe(false);
	});

	it("rejects a zero attach_to number", () => {
		expect(file_upstream_attach_to.safeParse({ repo: "f0rbit/depot", number: 0 }).success).toBe(false);
	});

	it("rejects an empty needs_human title", () => {
		expect(file_upstream_needs_human.safeParse({ title: "", instructions: "x" }).success).toBe(false);
	});
});

const issue = { type: "issue" as const, repo: "f0rbit/depot", number: 42 };
const upstream_task = { id: "task_up", title: "upstream: crash on empty config" };
const consumer_ref = { id: "task_c", title: "fix consumer" };

describe("file_upstream_response", () => {
	it("parses filed with the task, issue and consumer", () => {
		const parsed = file_upstream_response.parse({
			kind: "filed",
			task: upstream_task,
			consumer_task: consumer_ref,
			issue,
			issue_url: "https://github.com/f0rbit/depot/issues/42",
			warnings: [],
		});
		expect(parsed.kind).toBe("filed");
	});

	it("parses attached with the same shape but a distinct kind", () => {
		const parsed = file_upstream_attached.parse({
			kind: "attached",
			task: upstream_task,
			consumer_task: null,
			issue,
			issue_url: "https://github.com/f0rbit/depot/issues/42",
			warnings: ["no_releases_seen"],
		});
		expect(parsed.kind).toBe("attached");
		expect(parsed.warnings).toEqual(["no_releases_seen"]);
	});

	it("parses filed_unlinked with a nullable mirror task", () => {
		const parsed = file_upstream_filed_unlinked.parse({
			kind: "filed_unlinked",
			task: null,
			consumer_task: consumer_ref,
			issue,
			issue_url: "https://github.com/f0rbit/depot/issues/42",
			warnings: [],
		});
		expect(parsed.kind).toBe("filed_unlinked");
		expect(parsed.task).toBeNull();
	});

	it("parses duplicates with candidates", () => {
		const parsed = file_upstream_duplicates.parse({
			kind: "duplicates",
			candidates: [{ task_id: "task_dupe", title: "crash on empty config", issue, score: 0.93 }],
		});
		expect(parsed.candidates).toHaveLength(1);
		expect(parsed.candidates[0].issue).toEqual(issue);
	});

	it("rejects an empty candidates array", () => {
		expect(file_upstream_duplicates.safeParse({ kind: "duplicates", candidates: [] }).success).toBe(false);
	});

	it("rejects an unknown kind and a missing kind", () => {
		expect(file_upstream_response.safeParse({ kind: "bogus" }).success).toBe(false);
		expect(file_upstream_response.safeParse({ task: upstream_task }).success).toBe(false);
	});

	it("rejects an unknown warning code", () => {
		expect(
			file_upstream_filed.safeParse({
				kind: "filed",
				task: upstream_task,
				consumer_task: consumer_ref,
				issue,
				issue_url: "https://github.com/f0rbit/depot/issues/42",
				warnings: ["invented_warning"],
			}).success,
		).toBe(false);
	});
});

describe("file_upstream_error_wire", () => {
	it("parses the repo_not_installed envelope", () => {
		const parsed = file_upstream_error_wire.parse({
			error: "repo_not_installed",
			repo: "acme/widgets",
			install_url: "https://github.com/apps/devpad/installations/new",
		});
		expect(parsed.error).toBe("repo_not_installed");
	});

	it("rejects another error code", () => {
		expect(
			file_upstream_error_wire.safeParse({ error: "forbidden", repo: "acme/widgets", install_url: "x" }).success,
		).toBe(false);
	});
});
