/**
 * devpad-inbox (task 3.2) — shared fixtures for the inbox daemon/state/CLI
 * tests: schema-valid inbox items, list/digest pages, an auth error and the
 * in-memory InboxApi stand-in (the Provider pattern — never a mock).
 */

import { err, ok } from "@f0rbit/corpus";
import type { ApiResult, ApiResultError } from "@devpad/api";
import type {
	InboxDigestWire,
	InboxItemNeedsYou,
	InboxItemReview,
	InboxItemUnblocked,
	InboxItemUnmappedRepo,
	InboxListWire,
} from "@devpad/schema/inbox";
import type { InboxApi } from "../../src/inbox/daemon";

const CHANGED_AT = "2026-12-15T09:00:00.000Z";

export const unblocked_item = (overrides: Partial<InboxItemUnblocked> = {}): InboxItemUnblocked => ({
	kind: "unblocked",
	key: "unblocked:task_1",
	project: { id: "project_widgets", slug: "widgets", repo: "acme/widgets" },
	task: { id: "task_1", title: "Fix frobnicator", url: "/todo/task_1" },
	autonomy: "notify",
	changed_at: CHANGED_AT,
	...overrides,
});

export const needs_you_item = (overrides: Partial<InboxItemNeedsYou> = {}): InboxItemNeedsYou => ({
	...unblocked_item(),
	kind: "needs_you",
	key: "needs_you:task_1",
	...overrides,
});

export const unmapped_repo_item = (overrides: Partial<InboxItemUnmappedRepo> = {}): InboxItemUnmappedRepo => ({
	kind: "unmapped_repo",
	key: "unmapped_repo:acme/strays",
	project: null,
	task: null,
	autonomy: "notify",
	changed_at: CHANGED_AT,
	repo: "acme/strays",
	open_count: 3,
	...overrides,
});

export const review_item = (overrides: Partial<InboxItemReview> = {}): InboxItemReview => ({
	kind: "review",
	review: "pipeline_gate",
	key: "review:pipeline_gate:run_1:staging",
	title: "groundwork: deploy to production (31cde94)",
	project: { id: "project_widgets", slug: "widgets", repo: "acme/widgets" },
	task: null,
	path: "/project/widgets/pipeline/runs/run_1",
	autonomy: "notify",
	changed_at: CHANGED_AT,
	...overrides,
});

export const list_page = (items: InboxListWire["items"], cursor: number | null, reset = false): InboxListWire => ({
	items,
	cursor,
	reset,
});

export const digest_wire = (unblocked: InboxItemUnblocked[] = []): InboxDigestWire => ({
	unblocked,
	needs_you: [],
	unreleased: [],
	stale: [],
	unmapped_repos: [],
});

export const auth_error = (
	message = "devpad rejected the API key (401) — run `devpad login`",
): ApiResult<InboxListWire> => err({ message, status_code: 401 } satisfies ApiResultError);

export type MemoryApi = InboxApi & {
	list_pages: Array<ApiResult<InboxListWire>>;
	digests: Array<ApiResult<InboxDigestWire>>;
	on_list?: () => void;
	list_calls: number;
	digest_calls: number;
	dismissed: string[];
};

const exhausted = <T>(what: string): ApiResult<T> => err({ message: `${what} page queue exhausted`, status_code: 503 });

export const memory_api = (options: Partial<Pick<MemoryApi, "list_pages" | "digests" | "on_list">> = {}): MemoryApi => {
	const api: MemoryApi = {
		list_pages: options.list_pages ?? [],
		digests: options.digests ?? [],
		on_list: options.on_list,
		list_calls: 0,
		digest_calls: 0,
		dismissed: [],
		list: async () => {
			api.list_calls += 1;
			api.on_list?.();
			return api.list_pages.shift() ?? exhausted("list");
		},
		digest: async () => {
			api.digest_calls += 1;
			return api.digests.shift() ?? exhausted("digest");
		},
		dismiss: async (key) => {
			api.dismissed.push(key);
			return ok({ ok: true as const, key });
		},
	};
	return api;
};
