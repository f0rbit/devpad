/**
 * devpad-inbox (task 2.5) — the `upstream file` CLI's pure surface: flag →
 * request mapping, consumer resolution, outcome classification and the
 * exit-code contract (0 filed/attached, 2 duplicates, 3 repo_not_installed,
 * 4 filed_unlinked, 1 other). No network, no client.
 */

import { describe, expect, test } from "bun:test";
import type { FileUpstreamDuplicateCandidate, FileUpstreamFiled, FileUpstreamResponse } from "@devpad/schema/inbox";
import {
	build_consumer,
	build_upstream_request,
	classify_upstream_result,
	outcome_lines,
	parse_attach_ref,
	repo_from_remote_url,
	type UpstreamFileFlags,
	upstream_exit_code,
} from "../../src/upstream-commands";

const flags = (overrides: Partial<UpstreamFileFlags> = {}): UpstreamFileFlags => ({
	repo: "acme/widgets",
	title: "Fix the frobnicator",
	task: "task_1",
	...overrides,
});

const ok_result = (value: FileUpstreamResponse) => ({ ok: true as const, value });
const err_result = (message: string, details?: Record<string, unknown>) => ({
	ok: false as const,
	error: { message, status_code: 404, details },
});

const filed_response = (): FileUpstreamFiled => ({
	kind: "filed",
	task: { id: "task_m", title: "Fix the frobnicator" },
	issue: { type: "issue", repo: "acme/widgets", number: 3 },
	issue_url: "https://github.com/acme/widgets/issues/3",
	consumer_task: { id: "task_c", title: "waiting on acme/widgets#3" },
	warnings: [],
});

const candidate = (task_id: string, number: number, score: number): FileUpstreamDuplicateCandidate => ({
	task_id,
	title: "Fix the frobnicator",
	issue: { type: "issue", repo: "acme/widgets", number },
	score,
});

describe("parse_attach_ref", () => {
	test("parses owner/name#N", () => {
		expect(parse_attach_ref("acme/widgets#12")).toEqual({ repo: "acme/widgets", number: 12 });
	});

	test("rejects malformed refs", () => {
		expect(parse_attach_ref("acme/widgets")).toBeNull();
		expect(parse_attach_ref("widgets#12")).toBeNull();
		expect(parse_attach_ref("acme/widgets#x")).toBeNull();
	});
});

describe("repo_from_remote_url", () => {
	test("parses ssh and https remotes", () => {
		expect(repo_from_remote_url("git@github.com:acme/widgets.git")).toBe("acme/widgets");
		expect(repo_from_remote_url("https://github.com/acme/widgets.git")).toBe("acme/widgets");
		expect(repo_from_remote_url("https://github.com/acme/widgets")).toBe("acme/widgets");
	});

	test("returns null for non-GitHub remotes", () => {
		expect(repo_from_remote_url("https://gitlab.com/acme/widgets.git")).toBeNull();
		expect(repo_from_remote_url("")).toBeNull();
	});
});

describe("build_consumer", () => {
	test("--task wins and rejects siblings", () => {
		expect(build_consumer(flags(), null)).toEqual({ ok: true, value: { task_id: "task_1" } });
		expect(build_consumer(flags({ project: "p" }), null).ok).toBe(false);
		expect(build_consumer(flags({ fromRepo: "o/r" }), null).ok).toBe(false);
	});

	test("--project and --from-repo map their variants", () => {
		expect(build_consumer(flags({ task: undefined, project: "p1" }), null)).toEqual({
			ok: true,
			value: { project_id: "p1" },
		});
		expect(build_consumer(flags({ task: undefined, fromRepo: "o/r" }), null)).toEqual({
			ok: true,
			value: { repo: "o/r" },
		});
	});

	test("falls back to the inferred cwd repo, else errors", () => {
		expect(build_consumer(flags({ task: undefined }), "o/r")).toEqual({ ok: true, value: { repo: "o/r" } });
		const none = build_consumer(flags({ task: undefined }), null);
		expect(none.ok).toBe(false);
	});
});

describe("build_upstream_request", () => {
	test("maps the happy path", () => {
		const request = build_upstream_request(flags({ until: "released" }), "body", null);
		expect(request.ok).toBe(true);
		if (!request.ok) return;
		expect(request.value).toEqual({
			target_repo: "acme/widgets",
			title: "Fix the frobnicator",
			body: "body",
			consumer: { task_id: "task_1" },
			complete_on: "released",
		});
	});

	test("--repo and --title are required", () => {
		expect(build_upstream_request(flags({ repo: undefined }), "", null).ok).toBe(false);
		expect(build_upstream_request(flags({ title: undefined }), "", null).ok).toBe(false);
	});

	test("--until and --autonomy are validated", () => {
		expect(build_upstream_request(flags({ until: "someday" }), "", null).ok).toBe(false);
		expect(build_upstream_request(flags({ autonomy: "yolo" }), "", null).ok).toBe(false);
		const request = build_upstream_request(flags({ autonomy: "queue" }), "", null);
		expect(request.ok).toBe(true);
		if (!request.ok) return;
		expect(request.value.autonomy).toBe("queue");
	});

	test("--needs-human + --instructions maps the human blocker", () => {
		const request = build_upstream_request(
			flags({ needsHuman: "review the patch", instructions: "after merge" }),
			"",
			null,
		);
		expect(request.ok).toBe(true);
		if (!request.ok) return;
		expect(request.value.needs_human).toEqual({ title: "review the patch", instructions: "after merge" });
	});

	test("--instructions without --needs-human is a usage error", () => {
		expect(build_upstream_request(flags({ instructions: "x" }), "", null).ok).toBe(false);
	});

	test("--attach parses and --attach with --force-new is contradictory", () => {
		const request = build_upstream_request(flags({ attach: "acme/widgets#7" }), "", null);
		expect(request.ok).toBe(true);
		if (!request.ok) return;
		expect(request.value.attach_to).toEqual({ repo: "acme/widgets", number: 7 });
		expect(build_upstream_request(flags({ attach: "bogus" }), "", null).ok).toBe(false);
		expect(build_upstream_request(flags({ attach: "acme/widgets#7", forceNew: true }), "", null).ok).toBe(false);
	});

	test("--force-new sets force_new", () => {
		const request = build_upstream_request(flags({ forceNew: true }), "", null);
		expect(request.ok).toBe(true);
		if (!request.ok) return;
		expect(request.value.force_new).toBe(true);
	});
});

describe("classify_upstream_result + upstream_exit_code", () => {
	test("filed and attached are exit 0", () => {
		const outcome = classify_upstream_result(ok_result(filed_response()));
		expect(upstream_exit_code(outcome)).toBe(0);
		const attached = classify_upstream_result(ok_result({ ...filed_response(), kind: "attached" }));
		expect(upstream_exit_code(attached)).toBe(0);
	});

	test("duplicates is a 200 answer classified to exit 2 with its candidates", () => {
		const outcome = classify_upstream_result(
			ok_result({ kind: "duplicates", candidates: [candidate("task_m", 3, 0.9)] }),
		);
		expect(outcome).toEqual({ kind: "duplicates", candidates: [candidate("task_m", 3, 0.9)] });
		expect(upstream_exit_code(outcome)).toBe(2);
	});

	test("filed_unlinked is exit 4", () => {
		const outcome = classify_upstream_result(ok_result({ ...filed_response(), kind: "filed_unlinked" }));
		expect(upstream_exit_code(outcome)).toBe(4);
	});

	test("repo_not_installed parses the error envelope to exit 3 with the install URL", () => {
		const outcome = classify_upstream_result(
			err_result("repo_not_installed", {
				error: "repo_not_installed",
				repo: "acme/widgets",
				install_url: "https://github.com/apps/devpad-dev/installations/new",
			}),
		);
		expect(outcome).toEqual({
			kind: "not_installed",
			repo: "acme/widgets",
			install_url: "https://github.com/apps/devpad-dev/installations/new",
		});
		expect(upstream_exit_code(outcome)).toBe(3);
	});

	test("any other error is exit 1", () => {
		const outcome = classify_upstream_result(err_result("upstream_error"));
		expect(upstream_exit_code(outcome)).toBe(1);
	});
});

describe("outcome_lines", () => {
	test("duplicates prints candidates and the attach/force-new hint", () => {
		const lines = outcome_lines({
			kind: "duplicates",
			candidates: [candidate("task_m", 3, 0.9)],
		});
		expect(lines.some((line) => line.includes("acme/widgets#3"))).toBe(true);
		expect(lines.some((line) => line.includes("--attach"))).toBe(true);
		expect(lines.some((line) => line.includes("--force-new"))).toBe(true);
	});

	test("not_installed prints the install URL", () => {
		const lines = outcome_lines({
			kind: "not_installed",
			repo: "acme/widgets",
			install_url: "https://github.com/apps/devpad-dev/installations/new",
		});
		expect(lines.some((line) => line.includes("https://github.com/apps/devpad-dev/installations/new"))).toBe(true);
	});

	test("filed_unlinked prints the retry hint", () => {
		const lines = outcome_lines({ kind: "ok", response: { ...filed_response(), kind: "filed_unlinked" } });
		expect(lines.some((line) => line.includes("idempotent"))).toBe(true);
	});

	test("filed prints warnings when present", () => {
		const lines = outcome_lines({ kind: "ok", response: { ...filed_response(), warnings: ["no_releases_seen"] } });
		expect(lines.some((line) => line.includes("no_releases_seen"))).toBe(true);
	});
});
