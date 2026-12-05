/**
 * Unit tests for the `projects create` CLI action. We drive the exported
 * `action_projects_create` with a hand-rolled fake ApiClient so the test
 * stays deterministic and offline; the real `devpad_projects_upsert` tool
 * (via getTool) runs on top of the fake, so the assertions cover both the
 * CLI's option mapping and the tool's create normalisation.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	action_projects_create,
	build_projects_create_input,
	validate_projects_create_options,
} from "../../src/commands/projects";
import { is_record } from "../../src/table";

type ApiOk<T> = { ok: true; value: T };
type ApiErr = { ok: false; error: { message: string; status_code?: number; code?: string } };
type ApiResult<T> = ApiOk<T> | ApiErr;

const ok = <T>(value: T): ApiOk<T> => ({ ok: true, value });

type Recorded = { kind: string; args: unknown[] };

type FakeClient = {
	calls: Recorded[];
	projects: {
		upsert: (input: Record<string, unknown>) => Promise<ApiResult<Record<string, unknown>>>;
		getById: (id: string) => Promise<ApiResult<Record<string, unknown>>>;
	};
};

const build_fake_client = (previous: Record<string, unknown> | null = null): FakeClient => {
	const calls: Recorded[] = [];
	return {
		calls,
		projects: {
			upsert: async (input) => {
				calls.push({ kind: "upsert", args: [input] });
				return ok({ id: "project_new", project_id: "slug", name: "n", ...input });
			},
			getById: async (id) => {
				calls.push({ kind: "getById", args: [id] });
				return previous === null
					? { ok: false, error: { message: "Resource not found", status_code: 404 } }
					: ok(previous);
			},
		},
	};
};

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

describe("build_projects_create_input", () => {
	test("--private maps to visibility PRIVATE", () => {
		const input = build_projects_create_input({ name: "x", private: true });
		expect(input.name).toBe("x");
		expect(input.visibility).toBe("PRIVATE");
	});

	test("--public maps to visibility PUBLIC (#183: DB default is PRIVATE)", () => {
		const input = build_projects_create_input({ name: "x", public: true });
		expect(input.visibility).toBe("PUBLIC");
	});

	test("without --private/--public visibility stays omitted", () => {
		expect(build_projects_create_input({ name: "x" }).visibility).toBeUndefined();
	});

	test("--id becomes project_id; --description is passed through", () => {
		const input = build_projects_create_input({ name: "x", description: "d", id: "custom-slug" });
		expect(input.description).toBe("d");
		expect(input.project_id).toBe("custom-slug");
	});
});

describe("validate_projects_create_options", () => {
	test("--private with --public is a usage error", () => {
		const result = validate_projects_create_options({ name: "x", private: true, public: true });
		expect(result.ok).toBe(false);
		expect(result.ok ? "" : result.error).toContain("mutually exclusive");
	});

	test("either flag alone is fine", () => {
		expect(validate_projects_create_options({ name: "x", private: true }).ok).toBe(true);
		expect(validate_projects_create_options({ name: "x", public: true }).ok).toBe(true);
	});
});

describe("action_projects_create", () => {
	test("--private produces visibility PRIVATE in the normalised upsert body", async () => {
		const client = build_fake_client();
		await action_projects_create(() => client as never)({ name: "My Tool", private: true });
		const upsert_calls = client.calls.filter((c) => c.kind === "upsert");
		expect(upsert_calls.length).toBe(1);
		const body = upsert_calls[0].args[0] as Record<string, unknown>;
		expect(body.visibility).toBe("PRIVATE");
		expect(body.name).toBe("My Tool");
	});

	test("without --private visibility is not forced", async () => {
		const client = build_fake_client();
		await action_projects_create(() => client as never)({ name: "My Tool" });
		const body = client.calls.filter((c) => c.kind === "upsert")[0].args[0] as Record<string, unknown>;
		expect(body.visibility).toBeUndefined();
	});

	test("project_id defaults to the slugified name; description null-fills on create", async () => {
		const client = build_fake_client();
		await action_projects_create(() => client as never)({ name: "My Cool Tool!" });
		const body = client.calls.filter((c) => c.kind === "upsert")[0].args[0] as Record<string, unknown>;
		expect(body.project_id).toBe("my-cool-tool");
		expect(body.description).toBeNull();
		expect(log_buffer.join("\n")).toContain("project_id: my-cool-tool");
	});

	test("--id overrides the slugified name", async () => {
		const client = build_fake_client();
		await action_projects_create(() => client as never)({ name: "My Tool", id: "custom" });
		const body = client.calls.filter((c) => c.kind === "upsert")[0].args[0] as Record<string, unknown>;
		expect(body.project_id).toBe("custom");
	});

	test("--json prints the full created project as the only stdout output", async () => {
		const client = build_fake_client();
		await action_projects_create(() => client as never)({ name: "My Tool", json: true });
		expect(log_buffer.length).toBe(1);
		const parsed: unknown = JSON.parse(log_buffer[0]);
		expect(is_record(parsed)).toBe(true);
		if (is_record(parsed)) {
			expect(parsed.id).toBe("project_new");
			expect(parsed.project_id).toBe("my-tool");
			expect(parsed.name).toBe("My Tool");
		}
		expect(log_buffer[0]).not.toContain("ID:");
	});

	test("--quiet prints only the created id", async () => {
		const client = build_fake_client();
		await action_projects_create(() => client as never)({ name: "My Tool", quiet: true });
		expect(log_buffer).toEqual(["project_new"]);
	});
});
