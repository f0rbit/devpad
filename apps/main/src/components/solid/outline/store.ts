import { getBrowserClient } from "@devpad/core/ui/client";
import { rank_between } from "@devpad/schema";
import type { Task, TaskRead } from "@devpad/schema";
import { createSignal } from "solid-js";
import { createStore, produce, reconcile } from "solid-js/store";
import { track } from "@/lib/pulse";
import { awaits_signoff, is_signoff_required } from "@/utils/sign-off";
import { is_completion_locked } from "@/utils/task-status";
import {
	buildOutlineNodes,
	childrenOf,
	type EdgeSummary,
	hasChildren,
	indexById,
	type OutlineTreeNode,
	type RollupCounts,
	type TaskById,
} from "./types";
import * as api from "./mutations";

const WINDOW_SIZE = 100;
const RIPPLE_MS = 650;
const TOAST_MS = 4600;
const TOAST_EXIT_MS = 220;

const prefersReducedMotion = (): boolean =>
	typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

export type ToastKind = "info" | "error" | "hook";
export type Toast = { id: string; message: string; kind: ToastKind; leaving: boolean; testid?: string };

export type OutlineStoreInput = {
	ownerId: string;
	projectId: string;
	zoomTask: TaskRead | null;
	/** Plain rows — the ancestors read isn't one of AD-19's enriched reads. */
	ancestors: Task[];
	nodes: TaskRead[];
	rollups: Partial<Record<string, RollupCounts>>;
	edgeSummary: Partial<Record<string, EdgeSummary>>;
	/** Travels to an approval task's sign-off. */
	openDecision: (id: string) => void;
};

/** The part of the input a zoom or travel replaces. */
export type OutlineViewData = Omit<OutlineStoreInput, "ownerId" | "projectId" | "openDecision">;

const collectIds = (nodes: OutlineTreeNode[]): string[] =>
	nodes.flatMap((n) => [n.id, ...(n.children ? collectIds(n.children) : [])]);

type OwnershipFacts = { issue: TaskRead["issue"]; locked_fields: TaskRead["locked_fields"] };

/**
 * Some write envelopes return the plain task row (done/reopen) and some carry
 * the AD-19 ownership facts alongside it (upsert/find). A refresh must never
 * drop the mirror binding — the issue chip and the locked-done guard both
 * read it from the cached row.
 */
const keep_ownership = (previous: TaskRead | undefined, row: Task, ownership?: OwnershipFacts): TaskRead => ({
	...row,
	issue: ownership ? ownership.issue : (previous?.issue ?? null),
	locked_fields: ownership ? ownership.locked_fields : (previous?.locked_fields ?? []),
});

/** Walks the already-built (windowed + compacted) tree in display order — the exact order j/k navigates. */
function flattenVisible(nodes: OutlineTreeNode[], expanded: ReadonlySet<string>): string[] {
	const out: string[] = [];
	for (const node of nodes) {
		out.push(node.id);
		if (node.children && node.children.length > 0 && expanded.has(node.id)) {
			out.push(...flattenVisible(node.children, expanded));
		}
	}
	return out;
}

export function createOutlineStore(input: OutlineStoreInput) {
	const [tasks, setTasks] = createStore<TaskById>(indexById(input.nodes));
	const [rollups, setRollups] = createStore<Partial<Record<string, RollupCounts>>>({ ...input.rollups });
	const [edgeSummary, setEdgeSummary] = createStore<Partial<Record<string, EdgeSummary>>>({ ...input.edgeSummary });

	/** A completion at `from_id` bumps every ancestor's cached fraction by exactly one — the known delta, not a recount. */
	const bumpRollupUpChain = (from_id: string) => {
		let cursor = tasks[from_id]?.parent_id ?? null;
		let first = true;
		while (cursor) {
			if (rollups[cursor]) {
				setRollups(
					cursor,
					produce((row: RollupCounts | undefined) => {
						if (!row) return;
						row.subtree_done = Math.min(row.subtree_total, row.subtree_done + 1);
						if (first) row.direct_done = Math.min(row.direct_total, row.direct_done + 1);
					}),
				);
			}
			first = false;
			cursor = tasks[cursor]?.parent_id ?? null;
		}
	};
	/** A completed task is never ready — the honest known-delta the same way `bumpRollupUpChain` avoids a full reload. */
	const markNotReady = (id: string) => {
		setEdgeSummary(
			produce((draft: Partial<Record<string, EdgeSummary>>) => {
				const row = draft[id];
				if (row) row.ready = false;
			}),
		);
	};
	const [zoomTask, setZoomTask] = createSignal<TaskRead | null>(input.zoomTask);
	const [ancestors, setAncestors] = createSignal<Task[]>(input.ancestors);

	const initialNodes = buildOutlineNodes(input.zoomTask?.id ?? null, tasks, new Set(), new Set(), WINDOW_SIZE);
	const [expanded, setExpanded] = createSignal<Set<string>>(new Set(collectIds(initialNodes)));
	const [compactOpen, setCompactOpen] = createSignal<Set<string>>(new Set());
	const [windowOpen, setWindowOpen] = createSignal<Set<string>>(new Set());
	const [selected, setSelected] = createSignal<string | null>(null);
	const [renamingId, setRenamingId] = createSignal<string | null>(null);
	const [rippling, setRippling] = createSignal<Set<string>>(new Set());
	const [toasts, setToasts] = createSignal<Toast[]>([]);
	const [pending, setPending] = createSignal<Set<string>>(new Set());

	const nodes = () => buildOutlineNodes(zoomTask()?.id ?? null, tasks, compactOpen(), windowOpen(), WINDOW_SIZE);
	const visibleIds = () => flattenVisible(nodes(), expanded());

	const toast = (message: string, kind: ToastKind = "info", testid?: string) => {
		const id = crypto.randomUUID();
		setToasts((prev) => [...prev, { id, message, kind, leaving: false, testid }]);
		setTimeout(() => {
			setToasts((prev) => prev.map((t) => (t.id === id ? { ...t, leaving: true } : t)));
			setTimeout(() => setToasts((prev) => prev.filter((t) => t.id !== id)), TOAST_EXIT_MS);
		}, TOAST_MS);
	};

	const flash = (id: string) => {
		setRippling((prev) => new Set(prev).add(id));
		setTimeout(
			() =>
				setRippling((prev) => {
					const next = new Set(prev);
					next.delete(id);
					return next;
				}),
			RIPPLE_MS,
		);
	};

	const withPending = async <T>(id: string, fn: () => Promise<T>): Promise<T> => {
		setPending((prev) => new Set(prev).add(id));
		try {
			return await fn();
		} finally {
			setPending((prev) => {
				const next = new Set(prev);
				next.delete(id);
				return next;
			});
		}
	};

	const toggleExpanded = (id: string) =>
		setExpanded((prev) => {
			const next = new Set(prev);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});

	const expand = (id: string) => setExpanded((prev) => new Set(prev).add(id));
	const setExpandedAll = (ids: string[]) => setExpanded(new Set(ids));

	const select = (id: string | null) => setSelected(id);

	const selectDelta = (delta: 1 | -1) => {
		const ids = visibleIds();
		if (ids.length === 0) return;
		const current = selected();
		const idx = current ? ids.indexOf(current) : -1;
		const next_idx = idx === -1 ? 0 : Math.min(Math.max(idx + delta, 0), ids.length - 1);
		setSelected(ids[next_idx] ?? null);
	};

	const reopenCompacted = (id: string) => setCompactOpen((prev) => new Set(prev).add(id));
	const recompact = (id: string) =>
		setCompactOpen((prev) => {
			const next = new Set(prev);
			next.delete(id);
			return next;
		});
	const showMore = (windowKey: string) => setWindowOpen((prev) => new Set(prev).add(windowKey));

	/** space — advance a leaf's progress one step; no-op past COMPLETED or on a parent/approval-only node's ring bullet. */
	const advance = async (id: string) => {
		const task = tasks[id];
		if (!task || pending().has(id)) return;
		if (hasChildren(id, tasks)) return; // parent rows advance via zoom, not the status dot

		// D3: a github-mirrored task's done is github's, not the UI's — never
		// send /done, just say where completion comes from. UNSTARTED →
		// IN_PROGRESS stays user-owned.
		if (task.progress === "IN_PROGRESS" && is_completion_locked(task)) {
			const ref = task.issue ? `#${String(task.issue.number)}` : "its issue";
			toast(`done comes from github: close ${ref}, or merge a PR with "Fixes ${ref}".`, "info", "mirror-done-hint");
			return;
		}

		if (await awaits_signoff(task, () => getBrowserClient().reviews.pending())) {
			input.openDecision(id);
			return;
		}

		if (task.progress === "UNSTARTED") {
			await withPending(id, () => api.startTask(id, input.ownerId)).then((result) => {
				if (!result.ok) {
					toast(`couldn't start "${task.title}": ${result.error.message}`, "error");
					return;
				}
				setTasks(id, keep_ownership(tasks[id], result.value.task, result.value));
			});
			return;
		}

		if (task.progress === "IN_PROGRESS") {
			const base_rev = task.rev;
			const result = await withPending(id, () => api.completeTask(id, base_rev));
			if (!result.ok) {
				if (is_signoff_required(result.error)) {
					toast(result.error.message, "error");
					input.openDecision(id);
					return;
				}
				if (result.error.status_code === 409) {
					const reload = await api.reloadTask(id);
					if (reload.ok && reload.value) setTasks(id, keep_ownership(tasks[id], reload.value.task, reload.value));
					toast(`"${task.title}" changed elsewhere — reloaded`, "error");
					return;
				}
				toast(`couldn't complete "${task.title}": ${result.error.message}`, "error");
				return;
			}

			setTasks(id, keep_ownership(tasks[id], result.value.completed));
			flash(id);
			bumpRollupUpChain(id);
			markNotReady(id);
			track("outline_task_completed", { project_id: input.projectId, task_id: id });

			// Ripple choreography replays the API's ACTUAL bubble chain, one hop
			// per beat — never a client-side guess of what "should" have
			// bubbled. `prefers-reduced-motion` bypasses the stagger/pulse
			// entirely (not just hiding the CSS animation): every ancestor
			// updates instantly, with one summary toast instead of a beat per hop.
			if (prefersReducedMotion()) {
				result.value.bubbled.forEach((step) => {
					setTasks(step.task.id, keep_ownership(tasks[step.task.id], step.task));
					bumpRollupUpChain(step.task.id);
					markNotReady(step.task.id);
				});
				if (result.value.bubbled.length > 0) {
					const n = result.value.bubbled.length;
					toast(`completed ${String(n)} ancestor${n > 1 ? "s" : ""}`);
				}
			} else {
				result.value.bubbled.forEach((step, i) => {
					setTimeout(
						() => {
							setTasks(step.task.id, keep_ownership(tasks[step.task.id], step.task));
							flash(step.task.id);
							bumpRollupUpChain(step.task.id);
							markNotReady(step.task.id);
						},
						240 * (i + 1),
					);
				});
			}

			if (result.value.hooks_fired.length > 0) {
				toast(`⚡ ${result.value.hooks_fired.join(", ")} fired`, "hook");
			}
		}
	};

	/** The zoomed node's own sign-off: it heads the view rather than being one of its rows. */
	const signOff = async () => {
		const task = zoomTask();
		if (!task || pending().has(task.id)) return;
		const result = await withPending(task.id, () => api.completeTask(task.id, task.rev));
		if (!result.ok) {
			toast(`couldn't complete "${task.title}": ${result.error.message}`, "error");
			return;
		}
		setZoomTask(keep_ownership(task, result.value.completed));
	};

	/** A sign-off decision completes the zoomed task server-side. */
	const reloadZoom = async () => {
		const task = zoomTask();
		if (!task) return;
		const result = await api.reloadTask(task.id);
		if (!result.ok || !result.value) {
			toast(`couldn't reload "${task.title}"`, "error");
			return;
		}
		setZoomTask(keep_ownership(task, result.value.task, result.value));
	};

	/** Policy-only reopen affordance — the server is the sole enforcement point; a rejection here is always surfaced, never silently swallowed. */
	const reopen = async (id: string) => {
		const task = tasks[id];
		if (!task || pending().has(id)) return;
		const result = await withPending(id, () => api.reopenTask(id));
		if (!result.ok) {
			toast(`couldn't reopen "${task.title}": ${result.error.message}`, "error");
			return;
		}
		setTasks(id, keep_ownership(tasks[id], result.value.reopened));
	};

	const startRename = (id: string) => setRenamingId(id);
	const cancelRename = () => setRenamingId(null);

	const commitRename = async (id: string, title: string) => {
		setRenamingId(null);
		const trimmed = title.trim();
		if (!trimmed || trimmed === tasks[id]?.title) return;
		const result = await api.renameTask(id, trimmed, input.ownerId);
		if (!result.ok) {
			toast(`rename failed: ${result.error.message}`, "error");
			return;
		}
		setTasks(id, keep_ownership(tasks[id], result.value.task, result.value));
	};

	const addChild = async (parentId: string | null, title: string) => {
		const trimmed = title.trim();
		if (!trimmed) return;
		const lastSibling = childrenOf(parentId, tasks).at(-1);
		const rank = rank_between(lastSibling?.rank ?? null, null);
		const result = await api.createChild({
			title: trimmed,
			owner_id: input.ownerId,
			project_id: input.projectId,
			parent_id: parentId,
			rank,
		});
		if (!result.ok) {
			toast(`couldn't add "${trimmed}": ${result.error.message}`, "error");
			return;
		}
		setTasks(result.value.task.id, keep_ownership(undefined, result.value.task, result.value));
		if (parentId) expand(parentId);
		setSelected(result.value.task.id);
		track("outline_task_created", { project_id: input.projectId, task_id: result.value.task.id });
	};

	/** tab/shift-tab reparent: tab nests under the previous sibling, shift-tab promotes to the grandparent. */
	const reparent = async (id: string, direction: "in" | "out") => {
		const task = tasks[id];
		if (!task) return;
		const siblings = childrenOf(task.parent_id, tasks);
		const idx = siblings.findIndex((s) => s.id === id);

		let newParentId: string | null;
		if (direction === "in") {
			const prevSibling = idx > 0 ? siblings[idx - 1] : null;
			if (!prevSibling) return;
			newParentId = prevSibling.id;
		} else {
			if (task.parent_id == null) return;
			// The zoom root itself never lives in `tasks` (it's rendered as the
			// page header, not a row) — its own parent comes from `ancestors()`.
			newParentId =
				task.parent_id === zoomTask()?.id ? (ancestors()[0]?.id ?? null) : (tasks[task.parent_id]?.parent_id ?? null);
		}

		const result = await api.reparentTask(id, newParentId, task.rev);
		if (!result.ok) {
			if (result.error.status_code === 409) {
				const reload = await api.reloadTask(id);
				if (reload.ok && reload.value) setTasks(id, reload.value.task);
				toast(`"${task.title}" changed elsewhere — reloaded`, "error");
				return;
			}
			toast(`couldn't reparent "${task.title}": ${result.error.message}`, "error");
			return;
		}
		setTasks(id, "parent_id", newParentId);
		setTasks(id, "rev", task.rev + 1);
		if (newParentId) expand(newParentId);
	};

	/** alt-↑/↓ — swaps rank with the previous/next sibling via `rank_between`, never a hand-constructed string. */
	const moveSibling = async (id: string, direction: "up" | "down") => {
		const task = tasks[id];
		if (!task) return;
		const siblings = childrenOf(task.parent_id, tasks);
		const idx = siblings.findIndex((s) => s.id === id);
		if (idx === -1) return;

		const targetIdx = direction === "up" ? idx - 1 : idx + 1;
		if (targetIdx < 0 || targetIdx >= siblings.length) return; // already at this edge — no-op

		const lower = direction === "up" ? (siblings[idx - 2]?.rank ?? null) : siblings[idx + 1].rank;
		const upper = direction === "up" ? siblings[idx - 1].rank : (siblings[idx + 2]?.rank ?? null);
		const newRank = rank_between(lower, upper);

		const result = await api.reorderTask(id, newRank, input.ownerId);
		if (!result.ok) {
			toast(`couldn't reorder "${task.title}": ${result.error.message}`, "error");
			return;
		}
		setTasks(id, keep_ownership(tasks[id], result.value.task, result.value));
	};

	return {
		tasks,
		rollups,
		edgeSummary,
		zoomTask,
		setZoomTask,
		ancestors,
		setAncestors,
		nodes,
		visibleIds,
		selected,
		select,
		selectDelta,
		expanded,
		toggleExpanded,
		expand,
		setExpandedAll,
		rippling,
		pending,
		toasts,
		toast,
		reopenCompacted,
		recompact,
		showMore,
		advance,
		signOff,
		reloadZoom,
		renamingId,
		startRename,
		cancelRename,
		commitRename,
		addChild,
		reparent,
		moveSibling,
		reopen,
		/**
		 * Wholesale swap for a zoom navigation — a fresh `tree()`/`ancestors()` fetch
		 * replaces the visible view entirely. `selectAfter` re-selects the node the
		 * caller zoomed out FROM, so ⇧z / crumb navigation keeps context instead of
		 * landing with nothing highlighted; zoom-in / direct-URL loads pass `null`.
		 */
		resetView: (data: OutlineViewData, selectAfter: string | null = null) => {
			setTasks(reconcile(indexById(data.nodes)));
			setRollups(reconcile({ ...data.rollups }));
			setEdgeSummary(reconcile({ ...data.edgeSummary }));
			setZoomTask(data.zoomTask);
			setAncestors(data.ancestors);
			const fresh = buildOutlineNodes(
				data.zoomTask?.id ?? null,
				indexById(data.nodes),
				new Set(),
				new Set(),
				WINDOW_SIZE,
			);
			setExpandedAll(collectIds(fresh));
			setCompactOpen(new Set<string>());
			setWindowOpen(new Set<string>());
			setSelected(selectAfter);
		},
	};
}

export type OutlineStore = ReturnType<typeof createOutlineStore>;
