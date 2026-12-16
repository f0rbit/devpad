/**
 * devpad-inbox (task 3.2) — the state file: schema-parsed reads, delta and
 * reset merges, counts, atomic writes (temp + rename, recorded by the
 * in-memory fs) and the digest backfill merge.
 */

import { describe, expect, test } from "bun:test";
import { inbox_state_file, type InboxStateFile } from "@devpad/schema/inbox";
import { memory_fs } from "../../src/inbox/runtime";
import {
	backfill_digest,
	compute_counts,
	empty_state,
	merge_list,
	read_state,
	remove_item,
	write_state_atomic,
} from "../../src/inbox/state";
import { digest_wire, list_page, needs_you_item, unblocked_item, unmapped_repo_item } from "./inbox-fixtures";

const CONTEXT = {
	config: { repo_roots: ["/data"], repo_overrides: {} },
	env: { HOME: "/home/u" },
	is_dir: (path: string): boolean => path === "/data/widgets",
};

const NOW = "2026-12-15T10:00:00.000Z";

describe("read_state", () => {
	test("a missing file reads as the empty state", () => {
		expect(read_state("/gone/inbox.json", memory_fs())).toEqual(empty_state());
	});

	test("a corrupt file reads as the empty state, never a throw", () => {
		expect(read_state("/state.json", memory_fs({ "/state.json": "{not json" }))).toEqual(empty_state());
		expect(read_state("/state.json", memory_fs({ "/state.json": '{"version": 99}' }))).toEqual(empty_state());
	});

	test("a schema-valid file parses", () => {
		const state = empty_state();
		const fs = memory_fs({ "/state.json": JSON.stringify(state) });
		expect(read_state("/state.json", fs)).toEqual(state);
	});
});

describe("merge_list", () => {
	test("a reset page replaces the item list wholesale", () => {
		const state: InboxStateFile = { ...empty_state(), items: [unblocked_item()], last_poll: "earlier" };
		const fresh = unblocked_item({ key: "unblocked:task_fresh", task: { id: "t", title: "fresh", url: "/u" } });
		const merged = merge_list(state, list_page([fresh], 7, true), CONTEXT, NOW);
		expect(merged.state.items.map((item) => item.key)).toEqual([fresh.key]);
		expect(merged.state.cursor).toBe(7);
		expect(merged.state.last_poll).toBe(NOW);
		expect(merged.state.last_error).toBeNull();
	});

	test("a delta page upserts by key and reports only the new keys", () => {
		const kept = unblocked_item();
		const added = needs_you_item({ key: "needs_you:task_2" });
		const state: InboxStateFile = { ...empty_state(), items: [kept], last_poll: "earlier", cursor: 5 };
		const merged = merge_list(state, list_page([kept, added], 6), CONTEXT, NOW);
		expect(merged.state.items).toHaveLength(2);
		expect(merged.added_keys).toEqual([added.key]);
		expect(merged.state.cursor).toBe(6);
	});

	test("counts track the merged items (needs_you, by_repo, by_workspace)", () => {
		const items = [unblocked_item(), needs_you_item({ key: "needs_you:task_2" }), unmapped_repo_item()];
		const merged = merge_list(empty_state(), list_page(items, 1, true), CONTEXT, NOW);
		expect(merged.state.counts.total).toBe(3);
		expect(merged.state.counts.needs_you).toBe(1);
		expect(merged.state.counts.by_repo["acme/widgets"]).toBe(2);
		expect(merged.state.counts.by_repo["acme/strays"]).toBe(1);
		// widgets resolves under /data; the strays repo has no workspace here.
		expect(merged.state.counts.by_workspace).toEqual({ "/data/widgets": 2 });
	});
});

describe("write_state_atomic", () => {
	test("writes a temp file and renames it over the target — one rename, no leftovers", () => {
		const fs = memory_fs();
		const state = { ...empty_state(), cursor: 3 };
		const written = write_state_atomic("/state/inbox.json", state, fs);
		expect(written.ok).toBe(true);
		expect(fs.renamed).toHaveLength(1);
		const rename = fs.renamed[0];
		expect(rename.from.startsWith("/state/inbox.json.tmp-")).toBeTrue();
		expect(rename.to).toBe("/state/inbox.json");
		expect(fs.files.has(rename.from)).toBeFalse();
		const stored: unknown = JSON.parse(fs.files.get("/state/inbox.json") ?? "{}");
		expect(inbox_state_file.parse(stored).cursor).toBe(3);
	});

	test("a failed rename cleans up the temp file", () => {
		const fs = memory_fs();
		// break rename by making the source vanish between write and rename
		// — emulate with a rename that always fails.
		const failing = {
			...fs,
			rename: () => ({ ok: false as const, error: { kind: "io" as const, message: "disk full" } }),
		};
		const written = write_state_atomic("/state/inbox.json", empty_state(), failing);
		expect(written.ok).toBe(false);
		expect([...fs.files.keys()].some((key) => key.includes(".tmp-"))).toBeFalse();
	});

	test("round-trips through read_state", () => {
		const fs = memory_fs();
		const state = merge_list(empty_state(), list_page([unblocked_item()], 9, true), CONTEXT, NOW).state;
		expect(write_state_atomic("/state/inbox.json", state, fs).ok).toBe(true);
		expect(read_state("/state/inbox.json", fs)).toEqual(state);
	});
});

describe("digest backfill", () => {
	test("adds only the digest entries missing from state, same key de-dupe", () => {
		const known = unblocked_item({ key: "unblocked:task_1" });
		const state: InboxStateFile = { ...empty_state(), items: [known], last_poll: NOW };
		const result = backfill_digest(state, [known, unblocked_item({ key: "unblocked:task_2" })], CONTEXT);
		expect(result.state.items.map((item) => item.key)).toEqual(["unblocked:task_1", "unblocked:task_2"]);
		expect(result.added_keys).toEqual(["unblocked:task_2"]);
		expect(result.state.cursor).toBe(state.cursor);
	});

	test("digest_wire unblocked entries flow through the same merge", () => {
		const digest = digest_wire([unblocked_item({ key: "unblocked:task_9" })]);
		const result = backfill_digest(empty_state(), digest.unblocked, CONTEXT);
		expect(result.added_keys).toEqual(["unblocked:task_9"]);
	});
});

describe("remove_item", () => {
	test("drops the key and recomputes counts", () => {
		const a = unblocked_item({ key: "unblocked:task_1" });
		const b = needs_you_item({ key: "needs_you:task_2" });
		const state = merge_list(empty_state(), list_page([a, b], 1, true), CONTEXT, NOW).state;
		const removed = remove_item(state, "needs_you:task_2", CONTEXT);
		expect(removed.items.map((item) => item.key)).toEqual([a.key]);
		expect(removed.counts.needs_you).toBe(0);
		expect(removed.counts.total).toBe(1);
	});
});

describe("compute_counts standalone", () => {
	test("an item with no resolvable workspace is counted by repo only", () => {
		const counts = compute_counts([unmapped_repo_item()], CONTEXT);
		expect(counts.total).toBe(1);
		expect(counts.by_workspace).toEqual({});
	});
});
