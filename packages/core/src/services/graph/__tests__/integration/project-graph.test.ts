import { beforeEach, describe, expect, test } from "bun:test";
import { Database as BunSqlite } from "bun:sqlite";
import type { Database } from "@devpad/schema/database/types";
import { createBunDatabase, migrateBunDatabase } from "@devpad/schema/database/bun";
import { add_link } from "../../graph.js";
import { PROJECT_GRAPH_TASK_CAP, project_graph } from "../../project-graph.js";
import { refresh_rollup_chain } from "../../rollup.js";
import { create_test_db, seed_project, seed_task, seed_user } from "./helpers.js";

let db: Database;
let owner_id: string;

beforeEach(async () => {
	db = create_test_db();
	owner_id = (await seed_user(db)).id;
});

describe("project_graph", () => {
	test("returns every task in the project, including fold kinds", async () => {
		const project = await seed_project(db, owner_id);
		const plain = await seed_task(db, owner_id, { project_id: project.id, kind: "task" });
		const milestone = await seed_task(db, owner_id, { project_id: project.id, kind: "milestone" });
		const goal = await seed_task(db, owner_id, { project_id: project.id, kind: "goal" });
		// a task in a different project must not appear
		const other_project = await seed_project(db, owner_id);
		await seed_task(db, owner_id, { project_id: other_project.id });

		const result = await project_graph(db, { project_id: project.id, owner_id });

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.tasks.map((t) => t.id).toSorted()).toEqual([plain.id, milestone.id, goal.id].toSorted());
	});

	test("links are scoped to the project — a link crossing into another project is excluded", async () => {
		const project = await seed_project(db, owner_id);
		const a = await seed_task(db, owner_id, { project_id: project.id });
		const b = await seed_task(db, owner_id, { project_id: project.id });
		await add_link(db, { src_id: a.id, dst_id: b.id, kind: "blocks" });

		const other_project = await seed_project(db, owner_id);
		const outside = await seed_task(db, owner_id, { project_id: other_project.id });
		await add_link(db, { src_id: a.id, dst_id: outside.id, kind: "relates_to" });

		const result = await project_graph(db, { project_id: project.id, owner_id });

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.links).toHaveLength(1);
		expect(result.value.links[0]?.dst_id).toBe(b.id);
	});

	test("rollups are present for fold-kind (milestone/goal) tasks with children", async () => {
		const project = await seed_project(db, owner_id);
		const milestone = await seed_task(db, owner_id, { project_id: project.id, kind: "milestone" });
		await seed_task(db, owner_id, { project_id: project.id, parent_id: milestone.id, progress: "COMPLETED" });
		await seed_task(db, owner_id, { project_id: project.id, parent_id: milestone.id });
		await refresh_rollup_chain(db, milestone.id);

		const result = await project_graph(db, { project_id: project.id, owner_id });

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		const rollup = result.value.rollups[milestone.id];
		expect(rollup).toBeDefined();
		expect(rollup?.direct_total).toBe(2);
		expect(rollup?.direct_done).toBe(1);
	});

	test("another user's project is not found", async () => {
		const owner = await seed_user(db);
		const project = await seed_project(db, owner.id);
		const intruder = await seed_user(db);

		const result = await project_graph(db, { project_id: project.id, owner_id: intruder.id });

		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe("not_found");
	});

	test("a nonexistent project is not found", async () => {
		const result = await project_graph(db, { project_id: "project_does_not_exist", owner_id });

		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe("not_found");
	});

	test("a project over the task cap errors instead of silently truncating", async () => {
		const project = await seed_project(db, owner_id);
		for (let i = 0; i <= PROJECT_GRAPH_TASK_CAP; i++) {
			await seed_task(db, owner_id, { project_id: project.id });
		}

		const result = await project_graph(db, { project_id: project.id, owner_id });

		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe("project_graph_capped");
	});
});

const count_placeholders = (sql: string): number => sql.split("?").length - 1;

describe("project_graph D1 param budget", () => {
	// bun:sqlite's own variable limit is far above D1's 100, so the ONLY way to
	// prove the chunking is to count the `?` placeholders of every prepared
	// statement. bun:sqlite keeps `prepare` on the prototype; the defineProperty
	// shadow adds a counting own-property WITHOUT a cast (a Proxy over the
	// native object risks breaking native-receiver checks on the other methods).
	const create_counting_db = (): { counting_db: Database; counts: number[]; max_params: () => number } => {
		const sqlite = new BunSqlite(":memory:");
		migrateBunDatabase(sqlite);
		const counts: number[] = [];
		const raw_prepare = sqlite.prepare;
		Object.defineProperty(sqlite, "prepare", {
			value: (sql: string) => {
				counts.push(count_placeholders(sql));
				return raw_prepare.call(sqlite, sql);
			},
		});
		return { counting_db: createBunDatabase(sqlite), counts, max_params: () => Math.max(0, ...counts) };
	};

	test("150 tasks + links: everything returns and every statement stays ≤100 bound params", async () => {
		const { counting_db, counts, max_params } = create_counting_db();
		const owner = await seed_user(counting_db);
		const project = await seed_project(counting_db, owner.id);
		const task_ids: string[] = [];
		for (let i = 0; i < 150; i++) {
			const seeded = await seed_task(counting_db, owner.id, { project_id: project.id });
			task_ids.push(seeded.id);
		}
		for (let i = 0; i + 1 < task_ids.length; i++) {
			await add_link(counting_db, { src_id: task_ids[i], dst_id: task_ids[i + 1], kind: "relates_to" });
		}

		counts.length = 0;
		const result = await project_graph(counting_db, { project_id: project.id, owner_id: owner.id });

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.tasks).toHaveLength(150);
		// the i -> i+1 chain: every link has both ends inside the task set
		expect(result.value.links).toHaveLength(149);

		// D1's hard cap is 100 bound params per statement; the link chunks bind
		// 98 ids + 1 fixed param and the rollup chunks bind 99 — all ≤100, and
		// at least one statement is big enough to prove chunking happened.
		expect(max_params()).toBeLessThanOrEqual(100);
		expect(counts.some((count) => count >= 90)).toBe(true);
	});
});
