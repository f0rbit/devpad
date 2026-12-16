import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { api_keys, task, task_event, task_link, user } from "@devpad/schema/database/schema";
import { inbox_state_file } from "@devpad/schema/inbox";
import { build_machine_config, write_machine_config } from "../../packages/cli/src/inbox/config";
import { inbox_config_path, inbox_state_path } from "../../packages/cli/src/inbox/paths";
import { real_fs } from "../../packages/cli/src/inbox/runtime";
import { setupIntegration } from "../shared/base-integration-test";
import { with_test_db } from "../shared/test-db";
import { TEST_BASE_URL } from "./setup";

/**
 * devpad-inbox (task 3.2, AD-15) — the machine-side loop end to end: the REAL CLI (`inbox daemon --once`,
 * `inbox status --json`) as a subprocess against the shared integration server, in a throwaway
 * HOME/XDG tree. launchd and the Keychain are never touched: no install runs (the config is written
 * through the same helper `install` uses) and stub `security` / `terminal-notifier` / `tmux` binaries
 * lead PATH, so the key falls back to DEVPAD_API_KEY and notifications land in a log file.
 */

setupIntegration();

const RUN_ID = crypto.randomUUID().slice(0, 8);
const USER_ID = `user_inbox_daemon_${RUN_ID}`;
const CLI_ENTRY = join(import.meta.dir, "../../packages/cli/src/index.ts");

const sh_script = (body: string): string => `#!/bin/sh\n${body}\n`;

const unblocked_pair = async (): Promise<string> =>
	with_test_db(async (db) => {
		const now = new Date().toISOString();
		const base = {
			owner_id: USER_ID,
			project_id: null,
			visibility: "PRIVATE" as const,
			priority: "MEDIUM" as const,
			parent_id: null,
			rank: "",
			rev: 0,
			claimed_by: null,
			claimed_at: null,
			completion_policy: "manual" as const,
			kind: "task" as const,
		};
		const blocker = `task_daemon_b_${crypto.randomUUID().slice(0, 8)}`;
		const consumer = `task_daemon_c_${crypto.randomUUID().slice(0, 8)}`;
		await db.insert(task).values({
			...base,
			id: blocker,
			title: "blocker",
			progress: "COMPLETED",
			completed_via: "user",
		});
		await db.insert(task).values({ ...base, id: consumer, title: `consumer ${consumer}`, progress: "UNSTARTED" });
		await db.insert(task_link).values({ src_id: blocker, dst_id: consumer, kind: "blocks" });
		await db.insert(task_event).values({
			kind: "task.completed",
			subject_id: blocker,
			project_id: null,
			actor: "user",
			payload: { kind: "task.completed", via: "user" },
			occurred_at: now,
		});
		return consumer;
	});

describe("devpad inbox daemon (task 3.2) — real CLI against the integration server", () => {
	const root = mkdtempSync(join(tmpdir(), "devpad-inbox-e2e-"));
	const home = join(root, "home");
	const bin = join(root, "bin");
	const notify_log = join(root, "notifications.log");
	const env = { HOME: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_STATE_HOME: join(home, ".local/state") };
	let api_key = "";

	const run_cli = async (args: string[]): Promise<{ code: number; stdout: string; stderr: string }> => {
		const child = Bun.spawn([process.execPath, CLI_ENTRY, ...args], {
			env: {
				...env,
				PATH: `${bin}:/usr/bin:/bin`,
				DEVPAD_API_KEY: api_key,
				DEVPAD_BASE_URL: TEST_BASE_URL,
				NOTIFY_LOG: notify_log,
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, code] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		return { code, stdout, stderr };
	};

	const notifications = (): string[] =>
		existsSync(notify_log)
			? readFileSync(notify_log, "utf8")
					.split("\n")
					.filter((line) => line !== "")
			: [];

	beforeAll(async () => {
		mkdirSync(bin, { recursive: true });
		const stubs: Record<string, string> = {
			// 44 = "item not found": the Keychain is empty, so the key must come from the env fallback.
			security: sh_script('echo "could not be found" >&2\nexit 44'),
			"terminal-notifier": sh_script('echo "$*" >> "$NOTIFY_LOG"'),
			tmux: sh_script("exit 1"),
		};
		for (const [name, body] of Object.entries(stubs)) {
			const path = join(bin, name);
			writeFileSync(path, body);
			chmodSync(path, 0o755);
		}

		const built = build_machine_config(
			{ repo_roots: [join(home, "code")], repo_overrides: {}, machine_id: "machine_e2e" },
			home,
		);
		if (!built.ok) throw new Error(built.error);
		mkdirSync(join(home, ".config/devpad"), { recursive: true });
		const written = write_machine_config(inbox_config_path(env), built.value, real_fs);
		if (!written.ok) throw new Error(written.error.message);

		api_key = `devpad_inbox_daemon_${crypto.randomUUID()}`;
		await with_test_db(async (db) => {
			await db.insert(user).values({
				id: USER_ID,
				github_id: 91000 + Math.floor(Math.random() * 1000),
				name: "inbox-daemon-it",
				email: `${USER_ID}@test.example`,
				email_verified: new Date().toISOString(),
				image_url: "https://example.com/u.png",
				task_view: "list",
			});
			const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(api_key));
			const key_hash = Array.from(new Uint8Array(digest))
				.map((b) => b.toString(16).padStart(2, "0"))
				.join("");
			await db.insert(api_keys).values({ user_id: USER_ID, key_hash, scope: "devpad" });
		});
	});

	afterAll(() => {
		rmSync(root, { recursive: true, force: true });
	});

	test("first tick baselines silently; a new item notifies once; a repeat tick does not re-notify", async () => {
		const first = await unblocked_pair();
		const baseline = await run_cli(["inbox", "daemon", "--once"]);
		expect(baseline.code, baseline.stderr).toBe(0);
		expect(baseline.stdout).toContain("polled: 1 items, 0 notified");

		const state_path = inbox_state_path(env);
		const raw: unknown = JSON.parse(readFileSync(state_path, "utf8"));
		const state = inbox_state_file.parse(raw);
		expect(state.items.map((item) => item.key)).toEqual([`unblocked:${first}`]);
		expect(notifications()).toHaveLength(0);

		const second = await unblocked_pair();
		const delta = await run_cli(["inbox", "daemon", "--once"]);
		expect(delta.code, delta.stderr).toBe(0);
		expect(delta.stdout).toContain("1 notified");
		expect(notifications()).toHaveLength(1);
		expect(notifications()[0]).toContain(second);

		const repeat = await run_cli(["inbox", "daemon", "--once"]);
		expect(repeat.code, repeat.stderr).toBe(0);
		expect(repeat.stdout).toContain("0 notified");
		expect(notifications()).toHaveLength(1);

		const persisted = inbox_state_file.parse(JSON.parse(readFileSync(state_path, "utf8")) as unknown);
		expect(persisted.items).toHaveLength(2);
		// No temp file survives the atomic write, and the key is nowhere on disk.
		expect(readFileSync(state_path, "utf8")).not.toContain(api_key);
		expect(readFileSync(inbox_config_path(env), "utf8")).not.toContain(api_key);
	});

	test("status --json exposes the contract the sketchybar widget reads", async () => {
		const status = await run_cli(["inbox", "status", "--json"]);
		expect(status.code, status.stderr).toBe(0);
		const parsed: unknown = JSON.parse(status.stdout);
		expect(parsed).toMatchObject({ version: 1, total: 2, needs_you: 0, machine: { id: "machine_e2e" } });
		const items = (parsed as { items: Array<{ key: string; kind: string }> }).items;
		expect(items.map((item) => item.kind)).toEqual(["unblocked", "unblocked"]);
	});

	test("a rejected key stops the one-shot tick with a login hint", async () => {
		const saved = api_key;
		api_key = "devpad_not_a_real_key";
		const rejected = await run_cli(["inbox", "daemon", "--once"]);
		api_key = saved;
		expect(rejected.code).toBe(1);
		expect(rejected.stderr).toContain("devpad login");
	});
});
