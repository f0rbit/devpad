/**
 * Spike exit criteria for the workerd harness (verification-hardening 4.1).
 * Run via `bun run test:runtime` (builds both bundles first).
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	assert_migrated,
	dispose_runtime_cache,
	HARNESS_TMP_PREFIXES,
	ROOT,
	start_fixture,
	start_workerd,
} from "./workerd";

// Only this process's dirs (`<prefix><pid>-…`), so a concurrent run on the same tmp can't fake a leak.
const harness_tmp_dirs = (prefix: string): string[] =>
	readdirSync(tmpdir()).filter((name) => name.startsWith(`${prefix}${String(process.pid)}-`));

// The system tmp dir is shared with every other harness run on the machine
// (other worktrees, other agents), so leak checks compare against what was
// here before — the same before/after shape the `run-` check already uses.
const cache_dirs_before = harness_tmp_dirs(HARNESS_TMP_PREFIXES.cache);

// Children of this process only: other runs on the machine have their own workerd.
const workerd_pids = (): string[] => {
	const proc = Bun.spawnSync(["pgrep", "-P", String(process.pid), "-f", "workerd serve"]);
	return proc.stdout
		.toString()
		.split("\n")
		.filter((line) => line !== "");
};

const port_closed = async (url: string): Promise<boolean> => {
	const res = await fetch(url, { signal: AbortSignal.timeout(1000) }).then(
		() => false,
		() => true,
	);
	return res;
};

const health_schema_ok = (body: unknown): boolean =>
	typeof body === "object" && body !== null && "config_ok" in body && body.config_ok === true;

afterAll(async () => {
	await dispose_runtime_cache();
	expect(harness_tmp_dirs(HARNESS_TMP_PREFIXES.cache)).toEqual(cache_dirs_before);
});

describe("workerd harness", () => {
	test("1. bun drives start → /health → dispose reliably, 10/10, nothing leaked", async () => {
		const runs_before = harness_tmp_dirs(HARNESS_TMP_PREFIXES.run);
		const pids_before = workerd_pids();
		const started = performance.now();
		for (let run = 0; run < 10; run++) {
			const handle = await start_workerd({ worker: "main" });
			expect({ run, error: handle.ok ? null : handle.error }).toEqual({ run, error: null });
			if (!handle.ok) return;
			const res = await fetch(new URL("/health", handle.value.url));
			const body: unknown = await res.json();
			expect(res.status).toBe(200);
			expect(health_schema_ok(body)).toBe(true);
			// Guards the leak check below against matching nothing at all.
			expect(workerd_pids().length).toBeGreaterThan(pids_before.length);
			const { persist_dir, url } = handle.value;
			await handle.value.dispose();
			expect(existsSync(persist_dir)).toBe(false);
			expect(await port_closed(url)).toBe(true);
		}
		const elapsed_ms = Math.round(performance.now() - started);
		process.stderr.write(`workerd harness: 10 start/health/dispose runs in ${String(elapsed_ms)}ms\n`);
		expect(workerd_pids()).toEqual(pids_before);
		expect(harness_tmp_dirs(HARNESS_TMP_PREFIXES.run)).toEqual(runs_before);
	}, 60_000);

	test("orchestrator bundle boots with a complete env (/health config_ok)", async () => {
		const handle = await start_workerd({ worker: "orchestrator" });
		expect(handle.ok ? null : handle.error).toBeNull();
		if (!handle.ok) return;
		const res = await fetch(new URL("/health", handle.value.url));
		const body: unknown = await res.json();
		await handle.value.dispose();
		expect(res.status).toBe(200);
		expect(health_schema_ok(body)).toBe(true);
	}, 30_000);

	test("a missing bundle is a typed error, never a source fallback", async () => {
		const bundle = join(ROOT, "dist/_worker.js");
		const parked = `${bundle}.parked`;
		renameSync(bundle, parked);
		const handle = await start_workerd({ worker: "main" }).finally(() => {
			renameSync(parked, bundle);
		});
		expect(handle.ok).toBe(false);
		if (handle.ok) await handle.value.dispose();
		else expect(handle.error.kind).toBe("bundle_missing");
	});

	test("a bundle older than its sources is a typed bundle_stale error unless explicitly allowed", async () => {
		const bundle = join(ROOT, "packages/pipelines/dist/worker/index.js");
		const original = statSync(bundle);
		utimesSync(bundle, 1000, 1000);
		const previous = process.env.DEVPAD_ALLOW_STALE_BUNDLE;
		try {
			delete process.env.DEVPAD_ALLOW_STALE_BUNDLE;
			const stale = await start_workerd({ worker: "orchestrator" });
			expect(stale.ok ? null : stale.error.kind).toBe("bundle_stale");
			if (stale.ok) await stale.value.dispose();

			process.env.DEVPAD_ALLOW_STALE_BUNDLE = "1";
			const allowed = await start_workerd({ worker: "orchestrator" });
			expect(allowed.ok ? null : allowed.error).toBeNull();
			if (allowed.ok) await allowed.value.dispose();
		} finally {
			utimesSync(bundle, original.atime, original.mtime);
			if (previous === undefined) delete process.env.DEVPAD_ALLOW_STALE_BUNDLE;
			else process.env.DEVPAD_ALLOW_STALE_BUNDLE = previous;
		}
	}, 30_000);

	test("a copied template missing the newest migration is a typed migration_missing error", () => {
		const persist = mkdtempSync(join(tmpdir(), "devpad-workerd-selfcheck-"));
		try {
			mkdirSync(join(persist, "v3", "d1", "miniflare-D1DatabaseObject"), { recursive: true });
			const checked = assert_migrated(persist, "9999_not_applied");
			expect(checked.ok ? null : checked.error.kind).toBe("migration_missing");
		} finally {
			rmSync(persist, { recursive: true, force: true });
		}
	});

	test("2. D1 enforces foreign keys: pipeline_approval.decided_by = 'system' is rejected", async () => {
		const handle = await start_workerd({ worker: "main" });
		expect(handle.ok ? null : handle.error).toBeNull();
		if (!handle.ok) return;
		const { d1 } = handle.value;
		const run = async (sql: string, ...params: string[]): Promise<string | null> =>
			d1
				.prepare(sql)
				.bind(...params)
				.run()
				.then(
					() => null,
					(error: unknown) => (error instanceof Error ? error.message : String(error)),
				);

		const seeded = [
			await run("INSERT INTO user (id, name) VALUES ('user_fk', 'fk')"),
			await run("INSERT INTO pipeline_package (id, owner_id, name) VALUES ('pkg_fk', 'user_fk', 'fk')"),
			await run(
				"INSERT INTO pipeline_run (id, package_id, shape, resolved_rollout, resolved_gates) VALUES ('run_fk', 'pkg_fk', 'atomic', '{}', '{}')",
			),
		];
		const real_user = await run(
			"INSERT INTO pipeline_approval (id, run_id, stage_name, decided_by) VALUES ('appr_ok', 'run_fk', 'production', ?)",
			"user_fk",
		);
		const sentinel = await run(
			"INSERT INTO pipeline_approval (id, run_id, stage_name, decided_by) VALUES ('appr_bad', 'run_fk', 'production', ?)",
			"system",
		);
		await handle.value.dispose();

		expect(seeded).toEqual([null, null, null]);
		expect(real_user).toBeNull();
		expect(sentinel).toContain("FOREIGN KEY constraint failed");
	}, 30_000);

	test("3. unowned work after the response is lost; awaited and waitUntil work is not", async () => {
		const handle = await start_fixture("fire-and-forget.js", {
			outbound: () => new Response(null, { status: 204 }),
		});
		expect(handle.ok ? null : handle.error).toBeNull();
		if (!handle.ok) return;
		const hit = async (path: string): Promise<string> => (await fetch(new URL(path, handle.value.url))).text();

		expect(await hit("/void")).toBe("void");
		expect(await hit("/await")).toBe("await");
		expect(await hit("/wait-until")).toBe("wait-until");
		// one bounded wait: long past the 25ms timer the void route scheduled
		await Bun.sleep(500);
		const modes = handle.value.outbound().map((r) => new URL(r.url).searchParams.get("mode"));
		await handle.value.dispose();

		expect(modes).toContain("await");
		expect(modes).toContain("wait-until");
		expect(modes).not.toContain("void");
	}, 30_000);
});
