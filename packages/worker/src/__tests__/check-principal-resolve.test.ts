import { Database as BunSqlite } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { project as project_table, user as user_table } from "@devpad/schema";
import { createBunDatabase, migrateBunDatabase } from "@devpad/schema/database/bun";
import { resolve_check_principal } from "../middleware/check-principal.js";

const setup = async () => {
	const sqlite = new BunSqlite(":memory:");
	migrateBunDatabase(sqlite);
	const db = createBunDatabase(sqlite);
	await db.insert(user_table).values([
		{ id: "user_a", github_id: 1, name: "a" },
		{ id: "user_b", github_id: 2, name: "b" },
	]);
	return db;
};

const seed = (id: string, owner_id: string, deleted: boolean, visibility: "PRIVATE" | "DELETED" = "PRIVATE") => ({
	id,
	owner_id,
	project_id: "devpad",
	name: "devpad",
	deleted,
	visibility,
});

describe("resolve_check_principal (task 3.4b)", () => {
	test("soft-deleted rows are never part of the scope", async () => {
		const db = await setup();
		await db
			.insert(project_table)
			.values([seed("project_dead", "user_a", true), seed("project_live", "user_a", false)]);

		const principal = await resolve_check_principal(db, "test");
		expect(principal).not.toBeNull();
		expect([...(principal?.project_scope ?? [])]).toEqual(["project_live"]);
	});

	test("API-deleted rows (visibility DELETED) are never part of the scope", async () => {
		const db = await setup();
		await db
			.insert(project_table)
			.values([seed("project_gone", "user_a", false, "DELETED"), seed("project_live", "user_a", false)]);

		const principal = await resolve_check_principal(db, "test");
		expect([...(principal?.project_scope ?? [])]).toEqual(["project_live"]);
	});

	test("only a soft-deleted row resolves to no principal", async () => {
		const db = await setup();
		await db.insert(project_table).values([seed("project_dead", "user_a", true)]);

		expect(await resolve_check_principal(db, "test")).toBeNull();
	});

	test("two live rows sharing an allowlisted name fail closed", async () => {
		const db = await setup();
		await db.insert(project_table).values([seed("project_one", "user_a", false), seed("project_two", "user_b", false)]);

		expect(await resolve_check_principal(db, "test")).toBeNull();
	});
});
