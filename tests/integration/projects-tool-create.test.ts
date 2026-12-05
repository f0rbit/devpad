import { describe, expect, test } from "bun:test";
import { getTool } from "@devpad/api";
import { setupIntegration } from "../shared/base-integration-test";

const t = setupIntegration();

// The `devpad_projects_upsert` tool slugifies the name into project_id when
// it is omitted, so run-unique names keep slugs collision-free. These names
// are already slug-shaped (lowercase alphanumerics + hyphens), so the slug
// equals the name and `getByName` can fetch the typed row after creation.
let counter = 0;
const unique_name = (): string => `tool-create-${String(Date.now())}-${String(++counter)}`;

const upsert_tool = (): NonNullable<ReturnType<typeof getTool>> => {
	const tool = getTool("devpad_projects_upsert");
	if (!tool) throw new Error("tool devpad_projects_upsert not found");
	return tool;
};

describe("devpad_projects_upsert tool integration", () => {
	test("creates a project from a name only, with slug + null defaults", async () => {
		const name = unique_name();
		const result = await upsert_tool().execute(t.client, { name });
		if (result === null || typeof result !== "object") {
			throw new Error(`unexpected tool result: ${String(result)}`);
		}

		const fetched = await t.client.projects.getByName(name);
		if (!fetched.ok) throw new Error(`failed to fetch created project: ${fetched.error.message}`);
		t.cleanup.registerProject(fetched.value);

		expect(fetched.value.project_id).toBe(name);
		expect(fetched.value.name).toBe(name);
		expect(fetched.value.description).toBeNull();
		expect(fetched.value.specification).toBeNull();
		expect(fetched.value.repo_url).toBeNull();
		expect(fetched.value.repo_id).toBeNull();
		expect(fetched.value.icon_url).toBeNull();
		expect(fetched.value.link_url).toBeNull();
		expect(fetched.value.link_text).toBeNull();
		expect(fetched.value.current_version).toBeNull();
	});

	test("stores visibility PRIVATE when passed", async () => {
		const name = unique_name();
		const result = await upsert_tool().execute(t.client, { name, visibility: "PRIVATE" });
		if (result === null || typeof result !== "object") {
			throw new Error(`unexpected tool result: ${String(result)}`);
		}

		const fetched = await t.client.projects.getByName(name);
		if (!fetched.ok) throw new Error(`failed to fetch created project: ${fetched.error.message}`);
		t.cleanup.registerProject(fetched.value);
		expect(fetched.value.visibility).toBe("PRIVATE");
	});

	test("partial update via the tool keeps fields the caller omitted", async () => {
		const name = unique_name();
		const created_result = await upsert_tool().execute(t.client, {
			name,
			description: "original description",
			link_text: "original link",
			current_version: "1.2.3",
		});
		if (created_result === null || typeof created_result !== "object") {
			throw new Error(`unexpected tool result: ${String(created_result)}`);
		}

		const created = await t.client.projects.getByName(name);
		if (!created.ok) throw new Error(`failed to fetch created project: ${created.error.message}`);
		t.cleanup.registerProject(created.value);

		const updated_result = await upsert_tool().execute(t.client, {
			id: created.value.id,
			name,
			description: "changed description",
		});
		if (updated_result === null || typeof updated_result !== "object") {
			throw new Error(`unexpected tool result: ${String(updated_result)}`);
		}

		const fetched = await t.client.projects.getById(created.value.id);
		if (!fetched.ok) throw new Error(`failed to fetch updated project: ${fetched.error.message}`);
		expect(fetched.value.description).toBe("changed description");
		expect(fetched.value.link_text).toBe("original link");
		expect(fetched.value.current_version).toBe("1.2.3");
		expect(fetched.value.project_id).toBe(name);
	});
});
