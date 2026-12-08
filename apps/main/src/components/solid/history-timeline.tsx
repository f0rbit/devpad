// takes an array of HistoryAction[], draws a timeline of them.
// we want to add pagination as well.
// using solidjs

import IslandBoundary from "@/components/solid/pipelines/island-boundary";
import type { HistoryAction } from "@devpad/schema";
import ArrowRight from "lucide-solid/icons/arrow-right";
import Bot from "lucide-solid/icons/bot";
import FileMinus2 from "lucide-solid/icons/file-minus-2";
import FilePen from "lucide-solid/icons/file-pen";
import FilePlus2 from "lucide-solid/icons/file-plus-2";
import FolderMinus from "lucide-solid/icons/folder-minus";
import FolderPen from "lucide-solid/icons/folder-pen";
import FolderPlus from "lucide-solid/icons/folder-plus";
import GitBranch from "lucide-solid/icons/git-branch";
import ScanText from "lucide-solid/icons/scan-text";
import Type from "lucide-solid/icons/type";
import { createSignal, For, Show } from "solid-js";

const pageSize = () => 10;

export default function HistoryTimeline(props: { actions: HistoryAction[]; view: "project" | "task" | "account" }) {
	return (
		<IslandBoundary component="HistoryTimeline">
			<HistoryTimelineContent {...props} />
		</IslandBoundary>
	);
}

function HistoryTimelineContent(props: { actions: HistoryAction[]; view: "project" | "task" | "account" }) {
	// duplicate the actions x30 for testing
	const actions = props.actions;
	const [page, setPage] = createSignal(0);

	const pageCount = () => Math.ceil(actions.length / pageSize());

	const PageControls = () => {
		const renderPageNumbers = () => {
			const currentPage = page();
			const totalPages = pageCount();
			const maxVisiblePages = 5;
			const pageNumbers: (number | "...")[] = [];

			if (totalPages <= maxVisiblePages) {
				for (let i = 0; i < totalPages; i++) {
					pageNumbers.push(i);
				}
			} else {
				if (currentPage <= 2) {
					for (let i = 0; i < Math.min(maxVisiblePages - 1, totalPages); i++) {
						pageNumbers.push(i);
					}
					if (totalPages > maxVisiblePages) {
						pageNumbers.push("...");
						pageNumbers.push(totalPages - 1);
					}
				} else if (currentPage >= totalPages - 3) {
					pageNumbers.push(0);
					pageNumbers.push("...");
					for (let i = totalPages - maxVisiblePages + 1; i < totalPages; i++) {
						pageNumbers.push(i);
					}
				} else {
					pageNumbers.push(0);
					pageNumbers.push("...");
					for (let i = currentPage - 1; i <= currentPage + 1; i++) {
						pageNumbers.push(i);
					}
					pageNumbers.push("...");
					pageNumbers.push(totalPages - 1);
				}
			}

			return pageNumbers;
		};

		return (
			<div class="row row-sm">
				{renderPageNumbers().map((item) => (
					<a
						role="button"
						class="nav-link"
						aria-current={item === page() ? "page" : undefined}
						onClick={() => typeof item === "number" && setPage(item)}
					>
						{item === "..." ? "..." : item + 1}
					</a>
				))}
			</div>
		);
	};

	return (
		<div class="stack stack-lg">
			<div class="history-timeline">
				<For each={actions.slice(page() * pageSize(), page() * pageSize() + pageSize())}>
					{(action) => <TimelineItem action={action} view={props.view} />}
				</For>
			</div>
			<div>
				<div class="stack stack-lg">
					<PageControls />
				</div>
			</div>
		</div>
	);
}

function ActionIcon({ type }: { type: HistoryAction["type"] }) {
	switch (type) {
		case "SCAN":
			return <ScanText size={16} />;
		case "UPDATE_PROJECT":
			return <FolderPen size={16} />;
		case "CREATE_PROJECT":
			return <FolderPlus size={16} />;
		case "DELETE_PROJECT":
			return <FolderMinus size={16} />;
		case "CREATE_TASK":
			return <FilePlus2 size={16} />;
		case "UPDATE_TASK":
			return <FilePen size={16} />;
		case "DELETE_TASK":
			return <FileMinus2 size={16} />;
		case "CREATE_TAG":
		case "UPDATE_TAG":
		case "DELETE_TAG":
		case "CREATE_GOAL":
		case "UPDATE_GOAL":
		case "DELETE_GOAL":
		case "CREATE_MILESTONE":
		case "UPDATE_MILESTONE":
		case "DELETE_MILESTONE":
		case "CREATE_CHECKLIST":
		case "UPDATE_CHECKLIST":
		case "DELETE_CHECKLIST":
		case "ADVANCE_STAGE":
		default:
			return <span>?</span>;
	}
}

function TimelineItem({ action, view }: { action: HistoryAction; view: "project" | "task" | "account" }) {
	const ActionDate = () => {
		// Ensure 'action' is passed as a prop
		if (!action.created_at) {
			return null; // Handle the case where action or created_at is undefined
		}

		// Parse the UTC date and convert it to a Date object
		const utcDate = new Date(`${action.created_at}Z`);

		// Automatically detect the user's locale
		const userLocale = navigator.language || "en-US";

		// Format the date and time in the user's locale and convert it to local timezone
		const dateString = new Intl.DateTimeFormat(userLocale, {
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
		}).format(utcDate);

		const timeString = new Intl.DateTimeFormat(userLocale, {
			hour: "2-digit",
			minute: "2-digit",
			hour12: true,
			timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
		}).format(utcDate);

		return (
			<div class="date-highlighted row row-sm" style={{ color: "var(--fg-subtle)" }}>
				<div class="date">{timeString}</div>
				<div class="year">{dateString}</div>
			</div>
		);
	};

	const Data = () => {
		switch (action.type) {
			case "SCAN": {
				const message = action.data?.message ?? "";
				const status = action.data?.status ?? "";
				return (
					<div style="display: grid; grid-template-columns: min-content auto; align-items: center; gap: 5px;">
						<GitBranch size={16} />
						<span>{message}</span>
						<ArrowRight size={16} />
						<span>{status.toLowerCase()}</span>
					</div>
				);
			}
			case "UPDATE_TASK": {
				if (view === "task") return null;
				const title = action.data?.title;
				if (!title) return null;
				return (
					<div style="display: grid; grid-template-columns: min-content auto; align-items: center; gap: 5px;">
						<Type size={16} />
						<span>{title}</span>
					</div>
				);
			}
			case "CREATE_PROJECT":
			case "UPDATE_PROJECT":
			case "DELETE_PROJECT": {
				const { name, href } = action.data ?? {};
				if (!name || !href) return null;
				return (
					<div style="display: grid; grid-template-columns: min-content auto; align-items: center; gap: 5px;">
						<FolderPlus size={16} />
						<a href={`/project/${href}`}>{name}</a>
					</div>
				);
			}
			case "CREATE_TASK":
			case "DELETE_TASK":
			case "CREATE_TAG":
			case "UPDATE_TAG":
			case "DELETE_TAG":
			case "CREATE_GOAL":
			case "UPDATE_GOAL":
			case "DELETE_GOAL":
			case "CREATE_MILESTONE":
			case "UPDATE_MILESTONE":
			case "DELETE_MILESTONE":
			case "CREATE_CHECKLIST":
			case "UPDATE_CHECKLIST":
			case "DELETE_CHECKLIST":
			case "ADVANCE_STAGE":
				break;
		}
		return <></>;
	};

	return (
		<div class="history-timeline-item">
			<div class="row row-sm" style={{ "font-size": "smaller" }}>
				<ActionIcon type={action.type} />
				<Show when={action.channel === "api"}>
					<span class="ai-provenance" title="AI action">
						<Bot size={16} />
					</span>
				</Show>
				<ActionDate />
			</div>
			<div>{action.description}</div>
			<div style="padding-left: 15px; border-left: 1px solid var(--border); margin-left: 5px; font-size: 0.9em; color: var(--fg-subtle)">
				<Data />
			</div>
		</div>
	);
}
