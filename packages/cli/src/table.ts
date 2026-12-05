/**
 * @module @devpad/cli/table
 *
 * Table rendering for `-f table` output (#186). API list responses are richly
 * nested (e.g. `TaskWithDetails` = `{ task, codebase_tasks, tags }`), so the
 * raw object can never be handed to console-table-printer — every cell must
 * go through an explicit per-command projection that flattens the item into
 * plain strings. Nested or unknown values render as JSON, never
 * `[object Object]`.
 *
 * Keep this module zero-business-logic — pure projections + one printer.
 */

import { Table } from "console-table-printer";

export type TableRow = Record<string, string>;

export type RowProjection = (item: unknown) => TableRow;

export const is_record = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Render any cell value as a string. Primitives stringify directly; objects,
 * arrays and unknown shapes serialise to JSON so a nested value is always
 * readable instead of `[object Object]`.
 */
export const to_cell = (value: unknown): string => {
	if (value === null || value === undefined) return "";
	if (typeof value === "string") return value;
	if (typeof value === "number" || typeof value === "boolean") return String(value);
	return JSON.stringify(value);
};

const field = (record: Record<string, unknown>, key: string): string => to_cell(record[key]);

const fallback_row = (item: unknown): TableRow => ({ value: to_cell(item) });

/**
 * Tasks arrive as `TaskWithDetails` (`{ task, ... }`) from the API; a flat
 * task row is accepted too so hand-built fixtures keep working.
 */
export const task_row: RowProjection = (item) => {
	if (!is_record(item)) return fallback_row(item);
	const task = is_record(item.task) ? item.task : item;
	return {
		id: field(task, "id"),
		title: field(task, "title"),
		progress: field(task, "progress"),
		priority: field(task, "priority"),
		project: field(task, "project_id"),
		updated_at: field(task, "updated_at"),
	};
};

export const project_row: RowProjection = (item) => {
	if (!is_record(item)) return fallback_row(item);
	return {
		id: field(item, "project_id"),
		name: field(item, "name"),
		status: field(item, "status"),
		visibility: field(item, "visibility"),
		updated_at: field(item, "updated_at"),
	};
};

export const milestone_row: RowProjection = (item) => {
	if (!is_record(item)) return fallback_row(item);
	return {
		id: field(item, "id"),
		name: field(item, "name"),
		project: field(item, "project_id"),
		target_version: field(item, "target_version"),
		updated_at: field(item, "updated_at"),
	};
};

export const goal_row: RowProjection = (item) => {
	if (!is_record(item)) return fallback_row(item);
	return {
		id: field(item, "id"),
		name: field(item, "name"),
		milestone: field(item, "milestone_id"),
		target_time: field(item, "target_time"),
		updated_at: field(item, "updated_at"),
	};
};

export const tag_row: RowProjection = (item) => {
	if (!is_record(item)) return fallback_row(item);
	return {
		id: field(item, "id"),
		title: field(item, "title"),
		color: field(item, "color"),
	};
};

export const github_repo_row: RowProjection = (item) => {
	if (!is_record(item)) return fallback_row(item);
	return {
		name: field(item, "name"),
		full_name: field(item, "full_name"),
		private: field(item, "private"),
		default_branch: field(item, "default_branch"),
	};
};

export const github_branch_row: RowProjection = (item) => {
	if (!is_record(item)) return fallback_row(item);
	const commit = is_record(item.commit) ? item.commit : {};
	return {
		name: field(item, "name"),
		sha: field(commit, "sha"),
	};
};

export const api_key_row: RowProjection = (item) => {
	if (!is_record(item)) return fallback_row(item);
	return {
		id: field(item, "id"),
		name: field(item, "name"),
		scope: field(item, "scope"),
		project: field(item, "project_id"),
		enabled: field(item, "enabled"),
		last_used_at: field(item, "last_used_at"),
	};
};

/**
 * Key creation returns `{ message, key: { key: ApiKey, raw_key } }` — the
 * usable key fields live one level down.
 */
export const created_key_row: RowProjection = (item) => {
	if (!is_record(item)) return fallback_row(item);
	const nested = is_record(item.key) ? item.key : item;
	const key = is_record(nested.key) ? nested.key : nested;
	return api_key_row(key);
};

export const history_row: RowProjection = (item) => {
	if (!is_record(item)) return fallback_row(item);
	return {
		id: field(item, "id"),
		type: field(item, "type"),
		created_at: field(item, "created_at"),
	};
};

/**
 * Print rows through a projection. `rows` is the raw tool result: an array is
 * projected item-by-item, anything else is projected as a single row.
 */
export const print_table = (rows: unknown, project_row_fn: RowProjection): void => {
	const items = Array.isArray(rows) ? rows : [rows];
	const table = new Table();
	for (const item of items) table.addRow(project_row_fn(item));
	table.printTable();
};
