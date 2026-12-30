/**
 * @module core/services/pipelines/packages
 *
 * Read + write surface for {@link PipelinePackage} rows. The orchestrator
 * UI scopes packages by linked devpad project — a nullable FK
 * (`pipeline_package.project_id`) added in migration 0012. Existing
 * packages have `project_id = null` until they're linked.
 *
 * Surface:
 *
 * - `list_packages` — list packages, optionally filtered by
 *   `project_id`. Archived packages only with `include_archived`.
 * - `set_package_archived` — archive (refused while runs are in flight)
 *   or unarchive. `get_package` still returns archived packages so their
 *   run history stays readable; `require_unarchived` makes them inert.
 * - `get_package` — read one package by id, returns `not_found` when
 *   missing.
 * - `create_package` — insert a new row. Guards against duplicate id and
 *   invalid `project_id` FK (we don't rely on D1 to enforce — bun:sqlite
 *   has FKs off by default, matching D1's behaviour for these paths).
 * - `update_package` — partial update by id. `not_found` if absent.
 * - `delete_package` — refuses to delete a package that still has
 *   `pipeline_run` rows (returns conflict with the run count). Operators
 *   must clean up runs explicitly before deleting.
 */

import type { ExternalTarget, InsertPipelinePackage, PipelinePackage } from "@devpad/schema";
import { pipeline_package, pipeline_run, project, RUN_STATUSES } from "@devpad/schema/database/schema";
import type { Database } from "@devpad/schema/database/types";
import { err, ok, type Result } from "@f0rbit/corpus";
import { and, eq, inArray, isNull, notExists } from "drizzle-orm";
import { error_message_with_causes } from "../../utils/error-message.js";
import type { ServiceError } from "../errors.js";
import { parse_package_row } from "./row-parse.js";
import { RUN_IN_FLIGHT } from "./run-status.js";

export type ListPackagesFilter = {
	project_id?: string;
	include_archived?: boolean;
};

const IN_FLIGHT_STATUSES = RUN_STATUSES.filter((status) => RUN_IN_FLIGHT[status]);

const in_flight_runs_of = (db: Database, package_id: string) =>
	db
		.select({ id: pipeline_run.id })
		.from(pipeline_run)
		// inarray-small: the fixed run-status enum.
		.where(and(eq(pipeline_run.package_id, package_id), inArray(pipeline_run.status, IN_FLIGHT_STATUSES)));

/**
 * Refuses an archived package with a `package_archived` conflict. A
 * missing row passes: existence is the caller's concern.
 */
export const require_unarchived = async (db: Database, package_id: string): Promise<Result<void, ServiceError>> => {
	try {
		const rows = await db
			.select({ archived_at: pipeline_package.archived_at })
			.from(pipeline_package)
			.where(eq(pipeline_package.id, package_id));
		if ((rows.at(0)?.archived_at ?? null) === null) return ok(undefined);
		return err({
			kind: "conflict",
			resource: "pipeline_package",
			id: package_id,
			reason: "package_archived",
			message: `pipeline_package "${package_id}" is archived; unarchive it first`,
		});
	} catch (e) {
		return err({ kind: "db_error", message: error_message_with_causes(e) });
	}
};

/**
 * Archive or unarchive. Idempotent (a second archive keeps the original
 * timestamp). Archiving is ONE guarded UPDATE, so a run cannot slip in
 * between the in-flight check and the write.
 */
export const set_package_archived = async (
	db: Database,
	package_id: string,
	archived: boolean,
	now: string,
): Promise<Result<PipelinePackage, ServiceError>> => {
	try {
		const this_package = eq(pipeline_package.id, package_id);
		await db
			.update(pipeline_package)
			.set({ archived_at: archived ? now : null, updated_at: now, modified_by: "api" })
			.where(
				archived
					? and(this_package, isNull(pipeline_package.archived_at), notExists(in_flight_runs_of(db, package_id)))
					: this_package,
			);
		const current = await get_package(db, package_id);
		if (!current.ok || !archived || current.value.archived_at !== null) return current;

		const running = await in_flight_runs_of(db, package_id);
		return err({
			kind: "conflict",
			resource: "pipeline_package",
			id: package_id,
			reason: "active_runs",
			count: running.length,
			message: `pipeline_package "${package_id}" has ${String(running.length)} run(s) in flight; finish or cancel them first`,
		});
	} catch (e) {
		return err({ kind: "db_error", message: error_message_with_causes(e) });
	}
};

/**
 * List pipeline packages, optionally filtered by linked devpad project.
 * Returns an empty array when no rows match — never a `not_found` error.
 */
export const list_packages = async (
	db: Database,
	filter: ListPackagesFilter = {},
): Promise<Result<PipelinePackage[], ServiceError>> => {
	try {
		const conditions = [];
		if (filter.project_id !== undefined) conditions.push(eq(pipeline_package.project_id, filter.project_id));
		if (filter.include_archived !== true) conditions.push(isNull(pipeline_package.archived_at));

		const base = db.select().from(pipeline_package);
		const where =
			conditions.length === 0
				? base
				: conditions.length === 1
					? base.where(conditions[0])
					: base.where(and(...conditions));
		const rows = await where;
		const parsed: PipelinePackage[] = [];
		for (const row of rows) {
			const checked = parse_package_row(row);
			if (!checked.ok) return checked;
			parsed.push(checked.value);
		}
		return ok(parsed);
	} catch (e) {
		return err({ kind: "db_error", message: `failed to list pipeline_package: ${String(e)}` });
	}
};

/**
 * Read a single package by id. `not_found` propagates as a typed error
 * so the route boundary can map to 404.
 */
export const get_package = async (db: Database, package_id: string): Promise<Result<PipelinePackage, ServiceError>> => {
	try {
		const rows = await db.select().from(pipeline_package).where(eq(pipeline_package.id, package_id));
		const row = rows.at(0);
		if (!row) return err({ kind: "not_found", resource: "pipeline_package", id: package_id });
		return parse_package_row(row);
	} catch (e) {
		return err({
			kind: "db_error",
			message: `failed to read pipeline_package ${package_id}: ${String(e)}`,
		});
	}
};

export type CreatePackageInput = {
	id: string;
	name: string;
	owner_id: string;
	repo_url?: string | null;
	project_id?: string | null;
	default_template_ref?: string | null;
	/** External deploy mode (#155). Setting `external` without
	 * `external_target` is a validation error. */
	deploy_mode?: "orchestrated" | "external";
	external_target?: ExternalTarget | null;
};

/**
 * Insert a new pipeline package row. The id is supplied (canonical
 * convention: id == name). Returns conflict on duplicate; not_found on
 * a project_id that doesn't exist in the project table.
 */
export const create_package = async (
	db: Database,
	input: CreatePackageInput,
): Promise<Result<PipelinePackage, ServiceError>> => {
	try {
		const existing = await db.select().from(pipeline_package).where(eq(pipeline_package.id, input.id));
		if (existing[0]) {
			return err({
				kind: "conflict",
				resource: "pipeline_package",
				id: input.id,
				message: `pipeline_package "${input.id}" already exists`,
			});
		}

		if (input.project_id !== undefined && input.project_id !== null) {
			const project_row = await db.select().from(project).where(eq(project.id, input.project_id));
			if (!project_row[0]) {
				return err({ kind: "not_found", resource: "project", id: input.project_id });
			}
		}

		const now = new Date().toISOString();
		if (input.deploy_mode === "external" && input.external_target === undefined) {
			return err({
				kind: "validation_error",
				field: "external_target",
				message: "external packages require an external_target",
			});
		}
		const insert_values: InsertPipelinePackage = {
			id: input.id,
			owner_id: input.owner_id,
			name: input.name,
			repo_url: input.repo_url ?? null,
			project_id: input.project_id ?? null,
			default_template_ref: input.default_template_ref ?? null,
			script_name_overrides: null,
			deploy_mode: input.deploy_mode ?? "orchestrated",
			external_target: input.external_target ?? null,
			created_at: now,
			updated_at: now,
			created_by: "api",
			modified_by: "api",
			protected: false,
			deleted: false,
		};
		const inserted = await db.insert(pipeline_package).values(insert_values).returning();

		const row = inserted.at(0);
		if (!row)
			return err({
				kind: "store_error",
				operation: "insert_pipeline_package",
				message: "insert returned no row",
			});
		return ok(row);
	} catch (e) {
		return err({
			kind: "db_error",
			message: `failed to create pipeline_package "${input.id}": ${String(e)}`,
		});
	}
};

export type UpdatePackageInput = Partial<{
	repo_url: string | null;
	project_id: string | null;
	default_template_ref: string | null;
	script_name_overrides: Record<string, string> | null;
	deploy_mode: "orchestrated" | "external";
	external_target: ExternalTarget | null;
}>;

/**
 * Partially update a package. Only the fields present on `input` are
 * touched; missing keys preserve existing values. Returns `not_found`
 * when the id doesn't exist.
 */
export const update_package = async (
	db: Database,
	package_id: string,
	input: UpdatePackageInput,
): Promise<Result<PipelinePackage, ServiceError>> => {
	try {
		const existing = await db.select().from(pipeline_package).where(eq(pipeline_package.id, package_id));
		if (!existing[0]) return err({ kind: "not_found", resource: "pipeline_package", id: package_id });

		if (input.project_id !== undefined && input.project_id !== null) {
			const project_row = await db.select().from(project).where(eq(project.id, input.project_id));
			if (!project_row[0]) return err({ kind: "not_found", resource: "project", id: input.project_id });
		}

		const patch: Partial<InsertPipelinePackage> = { updated_at: new Date().toISOString(), modified_by: "api" };
		if ("repo_url" in input) patch.repo_url = input.repo_url;
		if ("project_id" in input) patch.project_id = input.project_id;
		if ("default_template_ref" in input) patch.default_template_ref = input.default_template_ref;
		if ("script_name_overrides" in input) patch.script_name_overrides = input.script_name_overrides;
		if ("deploy_mode" in input) patch.deploy_mode = input.deploy_mode;
		if ("external_target" in input) patch.external_target = input.external_target;

		const updated = await db.update(pipeline_package).set(patch).where(eq(pipeline_package.id, package_id)).returning();
		const row = updated.at(0);
		if (!row)
			return err({
				kind: "store_error",
				operation: "update_pipeline_package",
				message: "update returned no row",
			});
		return ok(row);
	} catch (e) {
		return err({
			kind: "db_error",
			message: `failed to update pipeline_package "${package_id}": ${String(e)}`,
		});
	}
};

/**
 * Delete a package. Refuses if pipeline_run rows still reference it —
 * returns conflict with the run count so the operator can clean up runs
 * first. We never cascade-delete runs.
 */
export const delete_package = async (db: Database, package_id: string): Promise<Result<void, ServiceError>> => {
	try {
		const existing = await db.select().from(pipeline_package).where(eq(pipeline_package.id, package_id));
		if (!existing[0]) return err({ kind: "not_found", resource: "pipeline_package", id: package_id });

		const runs = await db
			.select({ id: pipeline_run.id })
			.from(pipeline_run)
			.where(eq(pipeline_run.package_id, package_id));
		if (runs.length > 0) {
			return err({
				kind: "conflict",
				resource: "pipeline_package",
				id: package_id,
				reason: "active_runs",
				count: runs.length,
				message: `pipeline_package "${package_id}" still has ${String(runs.length)} run(s); delete them first`,
			});
		}

		await db.delete(pipeline_package).where(eq(pipeline_package.id, package_id));
		return ok(undefined);
	} catch (e) {
		return err({
			kind: "db_error",
			message: `failed to delete pipeline_package "${package_id}": ${String(e)}`,
		});
	}
};
