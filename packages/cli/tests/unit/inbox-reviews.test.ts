/**
 * "Waiting on you" in the terminal inbox: compatibility with older servers and
 * clients, removal once resolved, opening the page, auto mode, and counts.
 */

import { describe, expect, test } from "bun:test";
import { ok } from "@f0rbit/corpus";
import {
	inbox_item,
	inbox_list_wire,
	inbox_state_file,
	printable,
	type InboxListWire,
	type InboxStateFile,
} from "@devpad/schema/inbox";
import { z } from "zod";
import { build_status, open_key } from "../../src/inbox/commands";
import { build_machine_config, write_machine_config } from "../../src/inbox/config";
import { run_daemon_tick, type DaemonDeps } from "../../src/inbox/daemon";
import { page_url } from "../../src/inbox/open";
import { inbox_config_path, inbox_state_path } from "../../src/inbox/paths";
import { format_inbox_item } from "../../src/inbox/pick";
import { memory_provider } from "../../src/inbox/provider";
import { memory_fs, type Runner } from "../../src/inbox/runtime";
import { memory_service_manager } from "../../src/inbox/service-manager";
import { empty_state, merge_list, remove_item } from "../../src/inbox/state";
import { list_page, memory_api, needs_you_item, review_item, unblocked_item } from "./inbox-fixtures";

const ENV = { HOME: "/home/u" };
const BASE = "https://devpad.test.invalid/api/v1";
const NOW = "2026-12-15T12:00:00.000Z";

const built = build_machine_config({ repo_roots: ["/data"], repo_overrides: {}, machine_id: "m1" }, ENV.HOME);
if (!built.ok) throw new Error("fixture config invalid");
const CONFIG = built.value;
const CONTEXT = { config: CONFIG, env: ENV, is_dir: (path: string) => path === "/data/widgets" };

/** The response parser installed CLIs ship with. */
const installed_parser = z.object({
	items: z.array(inbox_item),
	cursor: z.number().int().nonnegative().nullable(),
	reset: z.boolean(),
});

const with_reviews = (page: InboxListWire, reviews = [review_item()]): InboxListWire => ({ ...page, reviews });

const merged = (state: InboxStateFile, page: InboxListWire) => merge_list(state, page, CONTEXT, NOW);

describe("compatibility", () => {
	test("a new client reads an older server's page as having no reviews", () => {
		const page = inbox_list_wire.parse({ items: [unblocked_item()], cursor: 1, reset: false });
		expect(merged(empty_state(), page).state.reviews).toEqual([]);
	});

	test("an installed parser accepts a page with reviews, and its items are the old kinds only", () => {
		const page = installed_parser.safeParse(with_reviews(list_page([unblocked_item()], 1)));
		expect(page.success).toBe(true);
		expect(inbox_item.options.map((option) => option.shape.kind.value)).not.toContain("review");
	});

	test("a state file holding reviews still parses for an older reader", () => {
		const state = merged(empty_state(), with_reviews(list_page([unblocked_item()], 1))).state;
		const older = inbox_state_file.omit({ reviews: true }).safeParse(state);
		expect(older.success && older.data.items).toHaveLength(1);
	});

	test("an unknown review sub-kind does not fail the poll", () => {
		const page = with_reviews(list_page([], 1), [review_item({ review: "something_new" })]);
		expect(inbox_list_wire.safeParse(page).success).toBe(true);
	});
});

describe("resolved items leave the state on the next poll", () => {
	test("a review decided elsewhere is removed", () => {
		const first = merged(empty_state(), with_reviews(list_page([], 1))).state;
		const next = merged(first, with_reviews(list_page([], 1), [])).state;
		expect(next.reviews).toEqual([]);
		expect(next.counts.total).toBe(0);
	});

	test("a needs_you task completed elsewhere is removed, a delta-gated item stays", () => {
		const first = merged(empty_state(), list_page([needs_you_item(), unblocked_item()], 1)).state;
		const next = merged(first, list_page([], 2));
		expect(next.state.items.map((item) => item.kind)).toEqual(["unblocked"]);
		expect(next.added_keys).toEqual([]);
	});

	test("a needs_you still listed is kept and not announced again", () => {
		const first = merged(empty_state(), list_page([needs_you_item()], 1)).state;
		const next = merged(first, list_page([needs_you_item()], 2));
		expect(next.state.items).toHaveLength(1);
		expect(next.added_keys).toEqual([]);
	});

	test("an approval task cached before its sign-off was listed shows once", () => {
		const first = merged(empty_state(), list_page([unblocked_item()], 1)).state;
		const signoff = review_item({ review: "signoff", task: unblocked_item().task });
		const next = merged(first, with_reviews(list_page([], 1), [signoff])).state;
		expect(next.items).toEqual([]);
		expect(next.counts.total).toBe(1);
	});

	test("dismissing removes a review locally", () => {
		const first = merged(empty_state(), with_reviews(list_page([], 1))).state;
		expect(remove_item(first, review_item().key, CONTEXT).reviews).toEqual([]);
	});
});

describe("daemon", () => {
	const deps_of = (pages: InboxListWire[], state: InboxStateFile) => {
		const fs = memory_fs({ [inbox_state_path(ENV)]: JSON.stringify(state) });
		expect(write_machine_config(inbox_config_path(ENV), CONFIG, fs).ok).toBe(true);
		const provider = memory_provider({ existing_dirs: ["/data/widgets"], live_sessions: ["widgets"] });
		const provider_options = (): string[] => provider.options.map((o) => `${o.name}=${o.value}`);
		const deps: DaemonDeps = {
			api: memory_api({ list_pages: pages.map((page) => ok(page)) }),
			config: CONFIG,
			env: ENV,
			fs,
			state_path: inbox_state_path(ENV),
			provider,
			digest_interval_ms: 60_000,
			interval_ms: 0,
		};
		return { deps, fs, provider, provider_options };
	};

	test("notifies once per new review and counts it as needing you", async () => {
		const page = with_reviews(list_page([], 1));
		const { deps, fs, provider } = deps_of([page, page], { ...empty_state(), last_poll: NOW });
		const first = await run_daemon_tick(deps, { run_digest: false });
		const second = await run_daemon_tick(deps, { run_digest: false });
		expect([first.ok, second.ok]).toEqual([true, true]);
		expect(provider.notifications).toHaveLength(1);
		const status = build_status({ env: ENV, fs, services: memory_service_manager() });
		expect(status.total).toBe(1);
		expect(status.needs_you).toBe(1);
		expect(status.items[0]).toEqual({
			key: review_item().key,
			kind: "review",
			title: review_item().title,
			repo: "acme/widgets",
		});
	});

	test("the tmux count goes back to zero once the review is decided", async () => {
		const pages = [with_reviews(list_page([], 1)), with_reviews(list_page([], 1), [])];
		const { deps, provider_options } = deps_of(pages, { ...empty_state(), last_poll: NOW });
		const first = await run_daemon_tick(deps, { run_digest: false });
		expect(first.ok).toBe(true);
		expect(provider_options()).toContain("@devpad_inbox_needs_you=1");
		const second = await run_daemon_tick(deps, { run_digest: false });
		expect(second.ok).toBe(true);
		expect(provider_options().slice(-2)).toEqual(["@devpad_inbox_n=0", "@devpad_inbox_needs_you=0"]);
	});

	test("auto mode never starts on a review", async () => {
		const { deps } = deps_of([with_reviews(list_page([], 1))], { ...empty_state(), last_poll: NOW });
		const calls: string[] = [];
		const tick = await run_daemon_tick(
			{
				...deps,
				auto: {
					tasks: {
						find: async (id) => {
							calls.push(id);
							return ok(null);
						},
						claim: async () => {
							throw new Error("a review must never be claimed");
						},
					},
					config: { ...CONFIG, auto: { enabled: true, auto_projects: ["project_widgets"] } },
					env: ENV,
					is_dir: CONTEXT.is_dir,
					runner: (cmd) => {
						calls.push(cmd.join(" "));
						return { exitCode: 0, stdout: "", stderr: "" };
					},
					now_ms: () => 0,
				},
			},
			{ run_digest: false },
		);
		expect(tick.ok && tick.value.auto_started).toBeNull();
		expect(calls).toEqual([]);
	});
});

describe("opening a review", () => {
	const open = (path: string, platform = "darwin") => {
		const state = merged(empty_state(), with_reviews(list_page([], 1), [review_item({ path })])).state;
		const calls: string[][] = [];
		const runner: Runner = (cmd) => {
			calls.push(cmd);
			return { exitCode: 0, stdout: "", stderr: "" };
		};
		const launched: string[][] = [];
		const launcher: Runner = (cmd) => {
			launched.push(cmd);
			return { exitCode: 0, stdout: "", stderr: "" };
		};
		const result = open_key(review_item().key, {
			...CONTEXT,
			fs: memory_fs({ [inbox_state_path(ENV)]: JSON.stringify(state) }),
			runner,
			launcher,
			base_url: BASE,
			platform,
		});
		return { result, calls, launched };
	};

	test("runs the platform opener with the page URL and nothing else", () => {
		const url = "https://devpad.test.invalid/project/widgets/docs?doc=a&x=$(id)";
		const path = "/project/widgets/docs?doc=a&x=$(id)";
		expect(open(path).calls).toEqual([["open", new URL(url).href]]);
		const linux = open(path, "linux");
		expect([linux.calls, linux.launched[0]?.[0]]).toEqual([[], "xdg-open"]);
	});

	test("refuses a cross-origin or malformed path without running anything", () => {
		const bad = [
			"https://evil.test.invalid/x",
			"//evil.test.invalid/x",
			"/\\evil.test.invalid/x",
			"/\t/evil.test.invalid/x",
			"\\\\evil.test.invalid/x",
			"//user@devpad.test.invalid/x",
			"//devpad.test.invalid@evil.test.invalid/x",
			"javascript:alert(1)",
			"project/widgets",
			"-a Calculator",
		];
		for (const path of bad) {
			const { result, calls } = open(path);
			expect([path, result.ok, calls.length]).toEqual([path, false, 0]);
		}
	});

	test("an encoded slash stays a path on the same origin", () => {
		expect(page_url(BASE, "/%2F%2Fevil.test.invalid/x")).toEqual(
			ok("https://devpad.test.invalid/%2F%2Fevil.test.invalid/x"),
		);
	});

	test("refuses a base URL that is not http(s)", () => {
		expect(page_url("file:///tmp/devpad", "/todo").ok).toBe(false);
	});
});

describe("terminal text", () => {
	test("a picker line carries the title and no control characters", () => {
		const title = `groundwork: deploy${String.fromCharCode(27)}[31m\nto production`;
		const line = format_inbox_item(review_item({ title }), { ascii: true, now: Date.parse(NOW) });
		expect(line.startsWith("* groundwork: deploy [31m to production ")).toBe(true);
		expect(printable(`a${String.fromCodePoint(0x202e)}b`)).toBe("a b");
	});
});
