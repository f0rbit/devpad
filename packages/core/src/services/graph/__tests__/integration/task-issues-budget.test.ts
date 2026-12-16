import { describe, expect, test } from "bun:test";
import { Database as BunSqlite } from "bun:sqlite";
import { task_issue } from "@devpad/schema/database/schema";
import type { Database } from "@devpad/schema/database/types";
import { createBunDatabase, migrateBunDatabase } from "@devpad/schema/database/bun";
import { seed_installation } from "../../../github/__tests__/helpers.js";
import { project_graph } from "../../project-graph.js";
import { seed_project, seed_task, seed_user } from "./helpers.js";

const count_placeholders = (sql: string): number => sql.split("?").length - 1;

// Same prepare-shadow as project-graph.test.ts: bun:sqlite's variable limit is
// far above D1's 100, so counting `?` placeholders is the only chunking proof.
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

describe("task ownership reads stay within the D1 param budget", () => {
	test("500 tasks + 500 mirror rows: everything enriched, every statement <=100 bound params", async () => {
		const { counting_db, counts, max_params } = create_counting_db();
		const owner = await seed_user(counting_db);
		const project = await seed_project(counting_db, owner.id);
		const installation = await seed_installation(counting_db, { user_id: owner.id });

		for (let i = 0; i < 500; i++) {
			const seeded = await seed_task(counting_db, owner.id, { project_id: project.id });
			await counting_db.insert(task_issue).values({
				task_id: seeded.id,
				installation_id: installation.installation_id,
				repo_id: 9001,
				repo: "octo-lab/widgets",
				number: i + 1,
				url: `https://github.com/octo-lab/widgets/issues/${String(i + 1)}`,
				node_id: `I_budget_${String(i)}`,
				state: "open",
				labels: [],
				comments: 0,
				complete_on: "closed",
				synced_at: new Date().toISOString(),
			});
		}

		counts.length = 0;
		const result = await project_graph(counting_db, { project_id: project.id, owner_id: owner.id });

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.tasks).toHaveLength(500);
		for (const item of result.value.tasks) {
			expect(item.issue).not.toBeNull();
			expect(item.locked_fields).toEqual(["title", "description"]);
		}
		expect(max_params()).toBeLessThanOrEqual(100);
		expect(counts.some((count) => count >= 90)).toBe(true);
	});
});
