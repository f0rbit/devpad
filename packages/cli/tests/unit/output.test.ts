/**
 * #187 — shared output convention for create/upsert commands:
 * human (default) = `ID: <id>` + details, `--json` = only the full created
 * object on stdout, `--quiet` = only the id on stdout.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { created_output_mode, print_created } from "../../src/output";

let log_buffer: string[];
let orig_log: typeof console.log;

beforeEach(() => {
	log_buffer = [];
	orig_log = console.log;
	console.log = ((...args: unknown[]) => log_buffer.push(args.map(String).join(" "))) as typeof console.log;
});

afterEach(() => {
	console.log = orig_log;
});

const created_object = { id: "task_1", title: "new task", progress: "UNSTARTED", tags: ["cli"] };

describe("created_output_mode", () => {
	test("no flags → human", () => {
		expect(created_output_mode({})).toEqual({ ok: true, value: "human" });
		expect(created_output_mode({ json: false, quiet: false })).toEqual({ ok: true, value: "human" });
	});

	test("--json → json; --quiet → quiet", () => {
		expect(created_output_mode({ json: true })).toEqual({ ok: true, value: "json" });
		expect(created_output_mode({ quiet: true })).toEqual({ ok: true, value: "quiet" });
	});

	test("--json + --quiet together is an error", () => {
		const decision = created_output_mode({ json: true, quiet: true });
		expect(decision.ok).toBe(false);
		expect(decision.ok ? "" : decision.error).toContain("mutually exclusive");
	});
});

describe("print_created", () => {
	test("human prints an ID line plus optional details", () => {
		print_created("human", { id: "task_1", object: created_object, details: ["project_id: my-tool"] });
		expect(log_buffer).toEqual(["ID: task_1", "project_id: my-tool"]);
	});

	test("quiet prints only the id — one clean stdout line", () => {
		print_created("quiet", { id: "task_1", object: created_object });
		expect(log_buffer).toEqual(["task_1"]);
	});

	test("json prints exactly one parseable JSON document", () => {
		print_created("json", { id: "task_1", object: created_object });
		expect(log_buffer.length).toBe(1);
		const parsed: unknown = JSON.parse(log_buffer[0]);
		expect(parsed).toEqual(created_object);
		expect(JSON.stringify(parsed)).not.toContain("ID:");
	});
});
