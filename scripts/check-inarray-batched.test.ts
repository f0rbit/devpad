import { describe, expect, test } from "bun:test";
import { audit_source } from "./check-inarray-batched";

const with_batch_import = (body: string): string =>
	`import { inArray } from "drizzle-orm";\nimport { batchedQuery, batched_write } from "./batch.js";\nimport { task } from "@devpad/schema/database/schema";\n${body}`;

describe("audit_source (check-inarray-batched)", () => {
	test("an inArray inside a batchedQuery callback passes", () => {
		const source = with_batch_import(`
			const rows = await batchedQuery(
				ids,
				(condition) => db.select().from(task).where(and(eq(task.deleted, false), condition)),
				task.id,
				1,
			);
		`);
		expect(audit_source("x.ts", source)).toStrictEqual([]);
	});

	test("an inArray inside a batched_write callback passes", () => {
		const source = with_batch_import(`
			await batched_write(
				ids,
				(condition) => db.delete(task_event).where(condition),
				task_event.id,
			);
		`);
		expect(audit_source("x.ts", source)).toStrictEqual([]);
	});

	test("a bare inArray with no marker is flagged", () => {
		const source = with_batch_import(`
			const rows = await db.select().from(task).where(and(eq(task.deleted, false), inArray(task.id, ids)));
		`);
		const violations = audit_source("x.ts", source);
		expect(violations).toHaveLength(1);
		expect(violations[0]?.line).toBe(5);
	});

	test("an explicit inarray-small marker on the same line or up to four lines above is allowed", () => {
		const same_line = with_batch_import(`
			const rows = await db.select().from(task).where(inArray(task.id, ids)); // inarray-small: fixed enum
		`);
		expect(audit_source("x.ts", same_line)).toStrictEqual([]);

		const line_above = with_batch_import(`
			// inarray-small: chunked manually above
			const rows = await db.select().from(task).where(inArray(task.id, chunk));
		`);
		expect(audit_source("x.ts", line_above)).toStrictEqual([]);

		const four_above = with_batch_import(`
			// inarray-small: bounded by the caller
			const rows = await db
				.select()
				.from(task)
				.where(inArray(task.id, ids));
		`);
		expect(audit_source("x.ts", four_above)).toStrictEqual([]);
	});

	test("a marker FIVE lines above does not cover the call", () => {
		const source = with_batch_import(`
			// inarray-small: too far away

			const rows = await db
				.select()
				.from(task)
				.where(inArray(task.id, ids));
		`);
		expect(audit_source("x.ts", source)).toHaveLength(1);
	});

	test("a bare inArray in a file that does not import the batch helpers is still flagged", () => {
		const source = `import { inArray } from "drizzle-orm";\nconst rows = await db.select().from(task).where(inArray(task.id, ids));\n`;
		expect(audit_source("x.ts", source)).toHaveLength(1);
	});

	test("multiple bare inArrays are each flagged with their own line", () => {
		const source = with_batch_import(`
			const a = await db.select().from(task).where(inArray(task.id, ids));
			const b = await db.select().from(task_link).where(inArray(task_link.src_id, ids));
		`);
		const violations = audit_source("x.ts", source);
		expect(violations).toHaveLength(2);
		expect(violations.map((v) => v.line)).toStrictEqual([5, 6]);
	});
});
