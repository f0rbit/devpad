import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import type { AppContext, AuthChannel } from "../bindings.js";
import {
	filter_to_scope,
	is_project_scope_denied,
	mint_scope_denial,
	project_scope_of,
	type ProjectScope,
} from "../middleware/scope-guard.js";

/**
 * phase 3 (task 3.4b-1) — unit coverage for the three scope-guard functions.
 * `project_scope_of` runs through a real Hono probe app so the Context it
 * reads is the genuine middleware-resolved shape, not a hand-rolled stub.
 */

const CHECK: AuthChannel = "check";
const API: AuthChannel = "api";
const USER: AuthChannel = "user";

const probe_body_schema = z.object({ scope: z.array(z.string()).nullable() });

const respond_scope = (c: Context<AppContext>): Response => {
	const scope = project_scope_of(c);
	return c.json({ scope: scope === null ? null : [...scope] });
};

const build_probe_app = (): Hono<AppContext> => {
	const app = new Hono<AppContext>();
	app.get("/probe/check-scoped", (c) => {
		c.set("auth_channel", CHECK);
		c.set("api_key_project_id", null);
		c.set("project_scope", new Set(["proj-allow"]));
		return respond_scope(c);
	});
	app.get("/probe/check-scope-unset", (c) => {
		c.set("auth_channel", CHECK);
		c.set("api_key_project_id", null);
		c.set("project_scope", null);
		return respond_scope(c);
	});
	app.get("/probe/api-key-scoped", (c) => {
		c.set("auth_channel", API);
		c.set("api_key_project_id", "proj-a");
		c.set("project_scope", null);
		return respond_scope(c);
	});
	app.get("/probe/api-key-unscoped", (c) => {
		c.set("auth_channel", API);
		c.set("api_key_project_id", null);
		c.set("project_scope", null);
		return respond_scope(c);
	});
	app.get("/probe/cookie-user", (c) => {
		c.set("auth_channel", USER);
		c.set("api_key_project_id", null);
		c.set("project_scope", null);
		return respond_scope(c);
	});
	return app;
};

const describe_scope = (scope: ProjectScope): string | null => (scope === null ? null : [...scope].join(","));

describe("project_scope_of (task 3.4b-1)", () => {
	const app = build_probe_app();
	const scope_at = async (path: string): Promise<ProjectScope> => {
		const response = await app.request(path);
		expect(response.status).toBe(200);
		const raw: unknown = await response.json();
		const parsed = probe_body_schema.parse(raw);
		return parsed.scope === null ? null : new Set(parsed.scope);
	};

	test("check channel → the resolved allowlisted project ids", async () => {
		expect(describe_scope(await scope_at("/probe/check-scoped"))).toBe("proj-allow");
	});

	test("check channel with an unset scope fails closed to the empty set", async () => {
		expect(describe_scope(await scope_at("/probe/check-scope-unset"))).toBe("");
	});

	test("API key with api_key_project_id → exactly that project", async () => {
		expect(describe_scope(await scope_at("/probe/api-key-scoped"))).toBe("proj-a");
	});

	test("legacy API key without a project scope → null (unrestricted)", async () => {
		expect(describe_scope(await scope_at("/probe/api-key-unscoped"))).toBeNull();
	});

	test("cookie auth → null (unrestricted)", async () => {
		expect(describe_scope(await scope_at("/probe/cookie-user"))).toBeNull();
	});
});

describe("is_project_scope_denied (task 3.4b-1)", () => {
	const scope = new Set(["proj-a", "proj-b"]);

	test("null scope is never denied, even for a null project id", () => {
		expect(is_project_scope_denied(null, "proj-a")).toBe(false);
		expect(is_project_scope_denied(null, null)).toBe(false);
		expect(is_project_scope_denied(null, undefined)).toBe(false);
	});

	test("a non-null scope denies a null/undefined resource project (fail closed)", () => {
		expect(is_project_scope_denied(scope, null)).toBe(true);
		expect(is_project_scope_denied(scope, undefined)).toBe(true);
	});

	test("a non-null scope denies ids outside the set and allows ids inside it", () => {
		expect(is_project_scope_denied(scope, "proj-a")).toBe(false);
		expect(is_project_scope_denied(scope, "proj-b")).toBe(false);
		expect(is_project_scope_denied(scope, "proj-c")).toBe(true);
	});
});

describe("mint_scope_denial", () => {
	const scopes = ["devpad", "blog", "media", "pulse", "all"] as const;
	const allowed = (channel: AuthChannel, caller: string | null) =>
		scopes.filter((requested) => mint_scope_denial(channel, caller, requested) === null);

	test("a signed-in person may create any type", () => {
		expect(allowed(USER, null)).toEqual([...scopes]);
	});

	test("an all key may create any type", () => {
		expect(allowed(API, "all")).toEqual([...scopes]);
	});

	test("any other key may create only its own type", () => {
		for (const scope of ["devpad", "blog", "media", "pulse"] as const) expect(allowed(API, scope)).toEqual([scope]);
	});

	test("a key with no scope, and the check principal, may create nothing", () => {
		expect(allowed(API, null)).toEqual([]);
		expect(allowed(CHECK, null)).toEqual([]);
	});
});

describe("filter_to_scope (task 3.4b-1)", () => {
	const items = [
		{ id: "t1", project_id: "proj-a" },
		{ id: "t2", project_id: "proj-c" },
		{ id: "t3", project_id: null },
		{ id: "t4", project_id: "proj-b" },
	] as const;

	test("null scope keeps every item (as a copy)", () => {
		const filtered = filter_to_scope(null, items, (item) => item.project_id);
		expect(filtered.map((item) => item.id)).toEqual(["t1", "t2", "t3", "t4"]);
		expect(filtered).not.toBe(items);
	});

	test("a non-null scope keeps only in-scope items, dropping null project ids", () => {
		const filtered = filter_to_scope(new Set(["proj-a", "proj-b"]), items, (item) => item.project_id);
		expect(filtered.map((item) => item.id)).toEqual(["t1", "t4"]);
	});

	test("empty result when no item matches the scope", () => {
		const filtered = filter_to_scope(new Set(["proj-z"]), items, (item) => item.project_id);
		expect(filtered).toEqual([]);
	});
});
