/**
 * devpad-inbox (task 3.2) — the install surface: flag/prompt answers →
 * validated machine config (no default paths, ~ expansion, template
 * validation via the schema), config round-trip through the fs facade, and
 * the status contract shape.
 */

import { describe, expect, test } from "bun:test";
import { INBOX_OPEN_COMMAND_DEFAULT } from "@devpad/schema/inbox";
import { build_machine_config, read_machine_config, write_machine_config } from "../../src/inbox/config";
import { build_status, parse_override } from "../../src/inbox/commands";
import { inbox_config_path, inbox_state_path } from "../../src/inbox/paths";
import { memory_fs } from "../../src/inbox/runtime";
import { memory_service_manager } from "../../src/inbox/service-manager";

const HOME = "/home/u";

describe("build_machine_config", () => {
	test("applies the schema's generic tmux defaults when commands are omitted", () => {
		const config = build_machine_config({ repo_roots: ["/data"], repo_overrides: {}, machine_id: "m1" }, HOME);
		expect(config.ok).toBe(true);
		if (config.ok) {
			expect(config.value.open_command).toBe(INBOX_OPEN_COMMAND_DEFAULT);
			expect(config.value.open_detached_command).toBe("tmux new-session -d -s {session} -c {path}");
			expect(config.value.auto.enabled).toBe(false);
			expect(config.value.auto.auto_projects).toEqual([]);
		}
	});

	test("fails without at least one repo root — no default path exists", () => {
		const config = build_machine_config({ repo_roots: [], repo_overrides: {}, machine_id: "m1" }, HOME);
		expect(!config.ok && config.error.includes("at least one repo root")).toBe(true);
	});

	test("expands ~ in roots and overrides", () => {
		const config = build_machine_config(
			{ repo_roots: ["~/dev"], repo_overrides: { "acme/strays": "~/elsewhere/strays" }, machine_id: "m1" },
			HOME,
		);
		expect(config.ok).toBe(true);
		if (config.ok) {
			expect(config.value.repo_roots).toEqual(["/home/u/dev"]);
			expect(config.value.repo_overrides["acme/strays"]).toBe("/home/u/elsewhere/strays");
		}
	});

	test("rejects a template without {path}", () => {
		const config = build_machine_config(
			{ repo_roots: ["/data"], repo_overrides: {}, machine_id: "m1", open_command: "open /data" },
			HOME,
		);
		expect(!config.ok && config.error.includes("open_command")).toBe(true);
	});

	test("rejects an override with an empty path", () => {
		const config = build_machine_config(
			{ repo_roots: ["/data"], repo_overrides: { "acme/x": "  " }, machine_id: "m1" },
			HOME,
		);
		expect(!config.ok && config.error.includes("empty path")).toBe(true);
	});
});

describe("parse_override", () => {
	test("owner/name=path", () => {
		expect(parse_override("acme/widgets=/data/w")).toEqual({
			ok: true,
			value: { repo: "acme/widgets", path: "/data/w" },
		});
	});
	test("paths may contain '='", () => {
		const parsed = parse_override("acme/w=/data/=w");
		expect(parsed.ok && parsed.value.path).toBe("/data/=w");
	});
	test("garbage errors", () => {
		expect(!parse_override("acme/widgets").ok).toBe(true);
	});
});

describe("config round-trip", () => {
	test("write then read returns the same validated config", () => {
		const fs = memory_fs();
		const path = inbox_config_path({ HOME });
		const built = build_machine_config({ repo_roots: ["/data"], repo_overrides: {}, machine_id: "m1" }, HOME);
		if (!built.ok) throw new Error("fixture config invalid");
		expect(write_machine_config(path, built.value, fs).ok).toBe(true);
		const read = read_machine_config(path, fs);
		expect(read.ok && read.value.machine_id).toBe("m1");
	});

	test("a missing config reads as not_found with an install hint", () => {
		const read = read_machine_config(inbox_config_path({ HOME }), memory_fs());
		expect(!read.ok && read.error.kind === "not_found" && read.error.message.includes("devpad inbox install")).toBe(
			true,
		);
	});

	test("a schema-invalid config reads as invalid", () => {
		const read = read_machine_config("/c.json", memory_fs({ "/c.json": '{"version": 2}' }));
		expect(!read.ok && read.error.kind === "invalid").toBe(true);
	});
});

describe("status contract", () => {
	test("the --json shape is stable and snake_case, always all keys", () => {
		const env = { HOME };
		const fs = memory_fs();
		const services = memory_service_manager();
		const status = build_status({ env, fs, services });
		expect(Object.keys(status).toSorted()).toEqual(
			[
				"auto",
				"by_project",
				"config_path",
				"counts",
				"cursor",
				"items",
				"last_error",
				"last_poll",
				"machine",
				"needs_you",
				"services",
				"state_path",
				"total",
				"version",
			].toSorted(),
		);
		expect(status.version).toBe(1);
		expect(status.machine).toBeNull();
		expect(status.auto).toBeNull();
		expect(status.total).toBe(0);
		expect(status.needs_you).toBe(0);
		expect(status.by_project).toEqual({});
		expect(status.items).toEqual([]);
		expect(status.counts).toEqual({ total: 0, needs_you: 0, by_repo: {}, by_workspace: {} });
		expect(status.services.daemon.installed).toBe(false);
		expect(status.services.digest.loaded).toBe(false);
		expect(status.config_path).toBe(inbox_config_path(env));
		expect(status.state_path).toBe(inbox_state_path(env));
	});

	test("machine + counts come from the config and state file", () => {
		const env = { HOME };
		const fs = memory_fs();
		const built = build_machine_config(
			{ repo_roots: ["/data"], repo_overrides: {}, machine_id: "machine_9", machine_name: "laptop" },
			HOME,
		);
		if (!built.ok) throw new Error("fixture config invalid");
		const stored = write_machine_config(inbox_config_path(env), built.value, fs);
		expect(stored.ok).toBe(true);
		fs.files.set(
			inbox_state_path(env),
			JSON.stringify({
				version: 1,
				items: [
					{
						kind: "needs_you",
						key: "needs_you:t1",
						project: { id: "p", slug: "widgets", repo: "acme/widgets" },
						task: { id: "t1", title: "T", url: "/t1" },
						autonomy: "notify",
						changed_at: "2026-12-15T09:00:00.000Z",
					},
				],
				cursor: 3,
				counts: { total: 1, needs_you: 1, by_repo: {}, by_workspace: {} },
				last_poll: "2026-12-15T09:00:00.000Z",
				last_error: null,
			}),
		);
		const status = build_status({ env, fs, services: memory_service_manager() });
		expect(status.machine).toEqual({ id: "machine_9", name: "laptop" });
		expect(status.counts.needs_you).toBe(1);
		expect(status.counts.by_repo["acme/widgets"]).toBe(1);
		expect(status.cursor).toBe(3);
		// The sketchybar widget (examples/sketchybar/devpad-inbox.lua) reads
		// these TOP-LEVEL keys: total / needs_you for the badge, items[] for
		// the popup rows (`repo#number`, `title`).
		expect(status.total).toBe(1);
		expect(status.needs_you).toBe(1);
		expect(status.by_project).toEqual({ widgets: 1 });
		expect(status.items).toEqual([{ key: "needs_you:t1", kind: "needs_you", title: "T", repo: "acme/widgets" }]);
	});
});
