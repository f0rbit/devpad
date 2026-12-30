import { describe, expect, test } from "bun:test";
import { slug_redirect, type ProjectById } from "./project-redirect";

const row = { id: "project_abc", project_id: "my slug", owner_id: "user_owner", deleted: false, visibility: "PRIVATE" };

/** `getById` answers like the worker: the row, or an error for an unknown id. */
const client_with = (rows: (typeof row)[]): ProjectById => ({
	projects: {
		getById: (id: string) => {
			const found = rows.find((r) => r.id === id);
			return Promise.resolve(
				found ? { ok: true, value: found } : { ok: false, error: { message: "not found", status_code: 404 } },
			);
		},
	} as unknown as ProjectById["projects"],
});

const moved = (project_id: string, user_id = "user_owner") => ({
	project_id,
	user_id,
	url: new URL(`https://devpad.test.invalid/project/${project_id}/work?node=task_1&x=a%20b`),
});

describe("slug_redirect", () => {
	test("sends the owner to the same path and query under the slug", async () => {
		const response = await slug_redirect(client_with([row]), moved("project_abc"));
		expect(response?.status).toBe(302);
		expect(response?.headers.get("Location")).toBe("/project/my%20slug/work?node=task_1&x=a%20b");
	});

	test("says nothing about a project the caller does not own", async () => {
		expect(await slug_redirect(client_with([row]), moved("project_abc", "user_other"))).toBeNull();
	});

	test("ignores unknown, deleted and non-row-id params", async () => {
		expect(await slug_redirect(client_with([]), moved("project_abc"))).toBeNull();
		expect(await slug_redirect(client_with([{ ...row, deleted: true }]), moved("project_abc"))).toBeNull();
		expect(await slug_redirect(client_with([{ ...row, visibility: "DELETED" }]), moved("project_abc"))).toBeNull();
		expect(await slug_redirect(client_with([{ ...row, id: "abc" }]), moved("abc"))).toBeNull();
	});
});
