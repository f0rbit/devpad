import { describe, expect, it } from "bun:test";
import { resolve_autonomy, AUTONOMY_LABELS, AUTONOMY_TAGS } from "../autonomy.js";
import { inbox_machine_config } from "../machine-config.js";
import { inbox_state_file } from "../state-file.js";
import { inbox_item, inbox_list_wire, inbox_digest_wire, inbox_dismiss_request } from "../wire.js";

const project_ref = { id: "project_x", slug: "devpad", repo: "f0rbit/devpad" };
const task_ref = { id: "task_x", title: "fix the thing", url: "/project/project_x/work?node=task_x" };
const base = {
	key: "unblocked:task_x",
	project: project_ref,
	task: task_ref,
	autonomy: "notify",
	changed_at: "2026-12-15T10:00:00Z",
};

const issue = { type: "issue" as const, repo: "f0rbit/depot", number: 7 };

describe("inbox_item", () => {
	it("parses every variant", () => {
		const items = [
			{ kind: "unblocked", ...base },
			{ kind: "issue_opened", ...base, issue, issue_url: "https://github.com/f0rbit/depot/issues/7" },
			{ kind: "issue_reopened", ...base, issue, issue_url: "https://github.com/f0rbit/depot/issues/7" },
			{ kind: "needs_you", ...base },
			{ kind: "shipped", ...base, issue, issue_url: "https://github.com/f0rbit/depot/issues/7" },
			{
				kind: "unmapped_repo",
				key: "unmapped_repo:7901",
				project: null,
				task: null,
				autonomy: "notify",
				changed_at: "2026-12-15T10:00:00Z",
				repo: "acme/widgets",
				open_count: 3,
			},
		];
		for (const item of items) expect(inbox_item.safeParse(item).success).toBe(true);
		expect(inbox_item.parse(items[0]).kind).toBe("unblocked");
	});

	it("rejects a needs_you without a task and an unmapped_repo with one", () => {
		expect(inbox_item.safeParse({ kind: "needs_you", ...base, task: null }).success).toBe(false);
		expect(
			inbox_item.safeParse({
				kind: "unmapped_repo",
				...base,
				repo: "acme/widgets",
				open_count: 1,
			}).success,
		).toBe(false);
	});

	it("rejects an unknown kind and a missing key", () => {
		expect(inbox_item.safeParse({ kind: "bogus", ...base }).success).toBe(false);
		expect(inbox_item.safeParse({ kind: "unblocked", ...base, key: undefined }).success).toBe(false);
	});

	it("rejects an unknown autonomy value", () => {
		expect(inbox_item.safeParse({ kind: "unblocked", ...base, autonomy: "yolo" }).success).toBe(false);
	});
});

describe("inbox_list_wire", () => {
	it("parses a page with items, a numeric cursor and the reset flag", () => {
		const parsed = inbox_list_wire.parse({
			items: [{ kind: "unblocked", ...base }],
			cursor: 928001,
			reset: false,
		});
		expect(parsed.cursor).toBe(928001);
		expect(parsed.reset).toBe(false);
	});

	it("parses the reset page with a null cursor", () => {
		const parsed = inbox_list_wire.parse({ items: [], cursor: null, reset: true });
		expect(parsed).toEqual({ items: [], cursor: null, reset: true });
	});

	it("rejects a string cursor", () => {
		expect(inbox_list_wire.safeParse({ items: [], cursor: "928001", reset: false }).success).toBe(false);
	});
});

describe("inbox_dismiss_request", () => {
	it("accepts a key and rejects an empty one", () => {
		expect(inbox_dismiss_request.parse({ key: "unblocked:task_x" })).toEqual({ key: "unblocked:task_x" });
		expect(inbox_dismiss_request.safeParse({ key: "" }).success).toBe(false);
		expect(inbox_dismiss_request.safeParse({}).success).toBe(false);
	});
});

describe("inbox_digest_wire", () => {
	it("parses the five groups", () => {
		const parsed = inbox_digest_wire.parse({
			unblocked: [{ kind: "unblocked", ...base }],
			needs_you: [{ kind: "needs_you", ...base }],
			unreleased: [
				{ key: "unreleased:task_x", task: task_ref, project: project_ref, changed_at: "2026-12-15T10:00:00Z" },
			],
			stale: [
				{ key: "stale:task_y", task: { ...task_ref, id: "task_y" }, project: null, changed_at: "2026-12-01T10:00:00Z" },
			],
			unmapped_repos: [
				{
					kind: "unmapped_repo",
					key: "unmapped_repo:7901",
					project: null,
					task: null,
					autonomy: "notify",
					changed_at: "2026-12-15T10:00:00Z",
					repo: "acme/widgets",
					open_count: 0,
				},
			],
		});
		expect(parsed.unreleased).toHaveLength(1);
		expect(parsed.stale[0].project).toBeNull();
	});

	it("rejects an unknown group", () => {
		expect(inbox_digest_wire.safeParse({ unblocked: [], needs_you: [], unreleased: [], stale: [] }).success).toBe(
			false,
		);
	});
});

describe("inbox_state_file", () => {
	const state = {
		version: 1,
		items: [{ kind: "unblocked", ...base }],
		cursor: 928005,
		counts: { total: 1, needs_you: 0, by_repo: { "f0rbit/depot": 1 }, by_workspace: { "~/dev": 1 } },
		last_poll: "2026-12-15T10:00:00Z",
		last_error: null,
	};

	it("parses version 1", () => {
		const parsed = inbox_state_file.parse(state);
		expect(parsed.version).toBe(1);
		expect(parsed.counts.by_repo["f0rbit/depot"]).toBe(1);
	});

	it("rejects an unknown version and a negative count", () => {
		expect(inbox_state_file.safeParse({ ...state, version: 2 }).success).toBe(false);
		expect(inbox_state_file.safeParse({ ...state, counts: { ...state.counts, total: -1 } }).success).toBe(false);
	});
});

describe("inbox_machine_config", () => {
	it("applies the generic tmux defaults and fills auto off", () => {
		const parsed = inbox_machine_config.parse({
			version: 1,
			repo_roots: ["~/dev"],
			machine_id: "mac-mini-1",
		});
		expect(parsed.open_command).toBe("tmux new-session -A -s {session} -c {path}");
		expect(parsed.open_detached_command).toBe("tmux new-session -d -s {session} -c {path}");
		expect(parsed.repo_overrides).toEqual({});
		expect(parsed.auto).toEqual({ enabled: false, auto_projects: [] });
	});

	it("fills the notify cap default on a pre-phase-6 config (additive, AD-26)", () => {
		const parsed = inbox_machine_config.parse({ version: 1, repo_roots: ["~/dev"], machine_id: "m" });
		expect(parsed.notify).toEqual({ per_repo_hourly: 5 });
	});

	it("accepts an explicit notify cap and rejects < 1 (AD-26)", () => {
		const parsed = inbox_machine_config.parse({
			version: 1,
			repo_roots: ["~/dev"],
			machine_id: "m",
			notify: { per_repo_hourly: 12 },
		});
		expect(parsed.notify).toEqual({ per_repo_hourly: 12 });
		expect(
			inbox_machine_config.safeParse({
				version: 1,
				repo_roots: ["~/dev"],
				machine_id: "m",
				notify: { per_repo_hourly: 0 },
			}).success,
		).toBe(false);
	});

	it("keeps a custom open command without {session} (the dotfiles template)", () => {
		const parsed = inbox_machine_config.parse({
			version: 1,
			repo_roots: ["~/dev"],
			machine_id: "m",
			open_command: "tmux-sessionizer {path}",
		});
		expect(parsed.open_command).toBe("tmux-sessionizer {path}");
	});

	it("requires repo_roots, machine_id and {path} in the open commands", () => {
		expect(inbox_machine_config.safeParse({ version: 1, machine_id: "m" }).success).toBe(false);
		expect(inbox_machine_config.safeParse({ version: 1, repo_roots: [] }).success).toBe(false);
		expect(
			inbox_machine_config.safeParse({
				version: 1,
				repo_roots: ["~/dev"],
				machine_id: "m",
				open_command: "open -a Terminal",
			}).success,
		).toBe(false);
	});

	it("validates repo_overrides keys as owner/name", () => {
		expect(
			inbox_machine_config.safeParse({
				version: 1,
				repo_roots: ["~/dev"],
				machine_id: "m",
				repo_overrides: { "acme/widgets": "~/work/widgets" },
			}).success,
		).toBe(true);
		expect(
			inbox_machine_config.safeParse({
				version: 1,
				repo_roots: ["~/dev"],
				machine_id: "m",
				repo_overrides: { widgets: "~/work/widgets" },
			}).success,
		).toBe(false);
	});
});

describe("resolve_autonomy (AD-16)", () => {
	it("defaults to notify", () => {
		expect(resolve_autonomy([], [])).toBe("notify");
		expect(resolve_autonomy(["bug"], ["priority-high"])).toBe("notify");
	});

	it("reads the GitHub label", () => {
		expect(resolve_autonomy([AUTONOMY_LABELS.queue], [])).toBe("queue");
		expect(resolve_autonomy([AUTONOMY_LABELS.auto], [])).toBe("auto");
	});

	it("reads the devpad tag", () => {
		expect(resolve_autonomy([], [AUTONOMY_TAGS.queue])).toBe("queue");
		expect(resolve_autonomy([], [AUTONOMY_TAGS.auto])).toBe("auto");
	});

	it("the tag wins over the label", () => {
		expect(resolve_autonomy([AUTONOMY_LABELS.auto], [AUTONOMY_TAGS.queue])).toBe("queue");
		expect(resolve_autonomy([AUTONOMY_LABELS.queue], [AUTONOMY_TAGS.auto])).toBe("auto");
	});
});
