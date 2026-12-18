/**
 * Local-only D1 migration check for 0023 (external deploy mode) and 0032
 * (inbox hardening).
 *
 * Applies migrations through 0022 on a throwaway local D1, seeds pipeline rows,
 * applies 0023, then asserts rows/FKs/indexes survived the pipeline_run rebuild.
 * The later migrations (0024+) are applied one wave at a time; the 0032 wave
 * seeds task_issue/tag/sync rows and asserts the partial mirror unique index,
 * the new columns' defaults, and row preservation. Never touches a remote
 * database: every wrangler call passes --local.
 */
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const source_dir = join(root, "packages/schema/src/database/drizzle");
const wrangler_bin = join(root, "node_modules/.bin/wrangler");
const db_name = "migration-check";
const target_migration = "0023_external_deploy_mode.sql";

const work = mkdtempSync(join(tmpdir(), "d1-migration-check-"));
const migrations_dir = join(work, "migrations");
const persist_dir = join(work, "state");
mkdirSync(migrations_dir);

writeFileSync(
	join(work, "wrangler.jsonc"),
	JSON.stringify({
		name: "migration-check",
		main: "worker.js",
		compatibility_date: "2025-01-01",
		d1_databases: [
			{ binding: "DB", database_name: db_name, database_id: "00000000-0000-0000-0000-000000000000", migrations_dir },
		],
	}),
);

const failures: string[] = [];

type Wrangler = { ok: boolean; out: string };

const wrangler = (args: string[]): Wrangler => {
	const proc = Bun.spawnSync([wrangler_bin, ...args, "--local", "--persist-to", persist_dir], {
		cwd: work,
		env: { ...process.env, CI: "1", NO_COLOR: "1" },
	});
	return { ok: proc.exitCode === 0, out: `${proc.stdout.toString()}${proc.stderr.toString()}` };
};

const apply = (): void => {
	const res = wrangler(["d1", "migrations", "apply", db_name]);
	if (res.ok) return;
	console.error(res.out);
	throw new Error("migrations apply failed");
};

type Row = Record<string, unknown>;

const query = (sql: string): Row[] => {
	const res = wrangler(["d1", "execute", db_name, "--json", "--command", sql]);
	if (!res.ok) throw new Error(`query failed: ${sql}\n${res.out}`);
	const start = res.out.search(/^\[\s*$/m);
	if (start < 0) throw new Error(`no JSON in output of: ${sql}\n${res.out}`);
	const parsed: unknown = (() => {
		try {
			const end = res.out.lastIndexOf("\n]") + 2;
			return JSON.parse(res.out.slice(start, end));
		} catch (error) {
			// Re-throw with the offending output attached -- the cause is
			// carried in the new error, never discarded.
			throw new Error(`unparseable JSON from: ${sql}\n${res.out}`, { cause: error });
		}
	})();
	if (!Array.isArray(parsed)) throw new Error(`unexpected output: ${res.out}`);
	const last: unknown = parsed[parsed.length - 1];
	if (typeof last !== "object" || last === null || !("results" in last) || !Array.isArray(last.results)) return [];
	return last.results as Row[];
};

const rejects = (sql: string): boolean => !wrangler(["d1", "execute", db_name, "--command", sql]).ok;

const check = (label: string, passed: boolean, detail?: unknown): void => {
	console.log(`${passed ? "PASS" : "FAIL"} ${label}`);
	if (passed) return;
	if (detail !== undefined) console.log(`     ${JSON.stringify(detail)}`);
	failures.push(label);
};

const snapshot = () => ({
	runs: query("SELECT id FROM pipeline_run ORDER BY id").map((r) => r.id),
	events: query("SELECT id FROM pipeline_stage_event ORDER BY id").map((r) => r.id),
	approvals: query("SELECT id FROM pipeline_approval ORDER BY id").map((r) => r.id),
	packages: query("SELECT id FROM pipeline_package ORDER BY id").map((r) => r.id),
});

const run = (): void => {
	const files = readdirSync(source_dir)
		.filter((name) => name.endsWith(".sql"))
		.toSorted();
	if (!files.includes(target_migration)) throw new Error(`${target_migration} not found`);
	for (const file of files.filter((name) => name < target_migration))
		copyFileSync(join(source_dir, file), join(migrations_dir, file));

	console.log("applying migrations through 0022");
	apply();

	query(
		[
			"INSERT INTO user (id, name) VALUES ('u1', 'tester')",
			"INSERT INTO pipeline_package (id, owner_id, name) VALUES ('pkg1', 'u1', 'demo')",
			"INSERT INTO pipeline_run (id, package_id, version_set_id, shape, resolved_rollout, resolved_gates) VALUES ('run1', 'pkg1', 'vs1', 'atomic', '{}', '{}')",
			"INSERT INTO pipeline_run (id, package_id, version_set_id, shape, resolved_rollout, resolved_gates, status) VALUES ('run2', 'pkg1', 'vs2', 'atomic', '{}', '{}', 'completed')",
			"INSERT INTO pipeline_stage_event (id, run_id, stage_name, kind, idempotency_hash) VALUES ('ev1', 'run1', 'staging', 'deploy_started', 'h1')",
			"INSERT INTO pipeline_stage_event (id, run_id, stage_name, kind, idempotency_hash) VALUES ('ev2', 'run1', 'staging', 'deploy_started', 'h1x')",
			"INSERT INTO pipeline_stage_event (id, run_id, stage_name, kind) VALUES ('ev3', 'run2', 'production', 'deploy_started')",
			"INSERT INTO pipeline_approval (id, run_id, stage_name, decision, decided_by) VALUES ('ap1', 'run1', 'production', 'approved', 'u1')",
		].join("; "),
	);
	const before = snapshot();
	check(
		"seed counts (2 runs, 3 events, 1 approval, 1 package)",
		before.runs.length === 2 &&
			before.events.length === 3 &&
			before.approvals.length === 1 &&
			before.packages.length === 1,
		before,
	);

	console.log(`applying ${target_migration}`);
	copyFileSync(join(source_dir, target_migration), join(migrations_dir, target_migration));
	apply();

	const error_migration = "0024_run_error.sql";
	console.log(`applying ${error_migration}`);
	copyFileSync(join(source_dir, error_migration), join(migrations_dir, error_migration));
	apply();
	const run_columns = query("SELECT name FROM pragma_table_info('pipeline_run')").map((r) => r.name);
	check("pipeline_run.error exists after 0024", run_columns.includes("error"), run_columns);

	const grant_migration = "0025_grant_auto_approved.sql";
	console.log(`applying ${grant_migration}`);
	copyFileSync(join(source_dir, grant_migration), join(migrations_dir, grant_migration));
	apply();
	const grant_columns = query("SELECT name FROM pragma_table_info('pipeline_grant')").map((r) => r.name);
	check("pipeline_grant.auto_approved exists after 0025", grant_columns.includes("auto_approved"), grant_columns);

	const trust_migration = "0026_oidc_trust_repo_ids.sql";
	console.log(`applying ${trust_migration}`);
	copyFileSync(join(source_dir, trust_migration), join(migrations_dir, trust_migration));
	apply();
	const trust_columns = query("SELECT name FROM pragma_table_info('pipeline_oidc_trust')").map((r) => r.name);
	check(
		"pipeline_oidc_trust.repository_id + repository_owner_id exist after 0026",
		trust_columns.includes("repository_id") && trust_columns.includes("repository_owner_id"),
		trust_columns,
	);

	const after = snapshot();
	check("pipeline_run rows + ids preserved", JSON.stringify(after.runs) === JSON.stringify(before.runs), after.runs);
	check(
		"pipeline_stage_event rows + ids preserved",
		JSON.stringify(after.events) === JSON.stringify(before.events),
		after.events,
	);
	check(
		"pipeline_approval rows + ids preserved",
		JSON.stringify(after.approvals) === JSON.stringify(before.approvals),
		after.approvals,
	);
	check(
		"pipeline_package rows + ids preserved",
		JSON.stringify(after.packages) === JSON.stringify(before.packages),
		after.packages,
	);

	const approval = query("SELECT run_id, decision, decided_by FROM pipeline_approval WHERE id = 'ap1'")[0];
	check(
		"approval columns preserved",
		approval.run_id === "run1" && approval.decision === "approved" && approval.decided_by === "u1",
		approval,
	);

	const fk = query("PRAGMA foreign_key_check");
	check("PRAGMA foreign_key_check empty", fk.length === 0, fk);

	check(
		"run with NULL version_set_id and commit_sha inserts",
		!rejects(
			"INSERT INTO pipeline_run (id, package_id, shape, resolved_rollout, resolved_gates) VALUES ('run3', 'pkg1', 'atomic', '{}', '{}')",
		),
	);
	check(
		"run with commit_sha inserts",
		!rejects(
			"INSERT INTO pipeline_run (id, package_id, commit_sha, shape, resolved_rollout, resolved_gates) VALUES ('run4', 'pkg1', 'abc', 'atomic', '{}', '{}')",
		),
	);

	check(
		"duplicate (run_id, idempotency_hash) rejected",
		rejects(
			"INSERT INTO pipeline_stage_event (id, run_id, stage_name, kind, idempotency_hash) VALUES ('ev4', 'run1', 'staging', 'deploy_started', 'h1')",
		),
	);
	check(
		"two NULL idempotency hashes allowed",
		!rejects(
			"INSERT INTO pipeline_stage_event (id, run_id, stage_name, kind) VALUES ('ev5', 'run1', 'staging', 'deploy_started')",
		) &&
			!rejects(
				"INSERT INTO pipeline_stage_event (id, run_id, stage_name, kind) VALUES ('ev6', 'run1', 'staging', 'deploy_started')",
			),
	);

	check(
		"child FK to pipeline_run enforced (orphan event rejected)",
		rejects(
			"INSERT INTO pipeline_stage_event (id, run_id, stage_name, kind) VALUES ('ev7', 'nope', 'staging', 'deploy_started')",
		),
	);

	check(
		"pipeline_dispatch insert ok",
		!rejects(
			"INSERT INTO pipeline_dispatch (id, run_id, stage_name, commit_sha) VALUES ('d1', 'run4', 'production', 'abc')",
		),
	);
	check(
		"pipeline_dispatch duplicate (run_id, stage_name) rejected",
		rejects(
			"INSERT INTO pipeline_dispatch (id, run_id, stage_name, commit_sha) VALUES ('d2', 'run4', 'production', 'abc')",
		),
	);

	const pkg = query(
		"SELECT deploy_mode, external_target IS NULL AS target_null FROM pipeline_package WHERE id = 'pkg1'",
	)[0];
	check(
		"pipeline_package.deploy_mode defaults to orchestrated",
		pkg.deploy_mode === "orchestrated" && pkg.target_null === 1,
		pkg,
	);

	const leftovers = query("SELECT name FROM sqlite_master WHERE name LIKE '\\_\\_%' ESCAPE '\\'");
	check("no leftover __tmp_/__new_ tables", leftovers.length === 0, leftovers);

	const final_fk = query("PRAGMA foreign_key_check");
	check("PRAGMA foreign_key_check empty after writes", final_fk.length === 0, final_fk);

	// ── 0032 (inbox hardening, AD-22/23/25/26) ────────────────────────────
	const inbox_migration = files.find((name) => name.startsWith("0032_"));
	if (inbox_migration === undefined) throw new Error("0032_*.sql not found");
	const inbox_pre = files.filter((name) => name > trust_migration && name < inbox_migration);
	console.log(`applying ${String(inbox_pre.length)} migrations through 0031`);
	for (const file of inbox_pre) copyFileSync(join(source_dir, file), join(migrations_dir, file));
	apply();

	query(
		[
			// Mirror rows the OLD global unique index allows: one active row for
			// (555, 1) plus a detached row for a different number. Both must
			// survive 0032 unchanged.
			"INSERT INTO task (id, owner_id, title) VALUES ('t1', 'u1', 'mirror a')",
			"INSERT INTO task (id, owner_id, title) VALUES ('t2', 'u1', 'mirror b')",
			"INSERT INTO task (id, owner_id, title) VALUES ('t3', 'u1', 'mirror c')",
			"INSERT INTO github_installation (installation_id, account_id, account_login, account_type, repository_selection, permissions) VALUES (101, 1, 'acme', 'Organization', 'all', '{}')",
			"INSERT INTO task_issue (task_id, installation_id, repo_id, repo, number, url, node_id, state, labels, synced_at) VALUES ('t1', 101, 555, 'acme/widgets', 1, 'https://github.com/acme/widgets/issues/1', 'nid1', 'open', '[]', '2026-01-01T00:00:00.000Z')",
			"INSERT INTO task_issue (task_id, installation_id, repo_id, repo, number, url, node_id, state, labels, synced_at, detached_at) VALUES ('t2', 101, 555, 'acme/widgets', 2, 'https://github.com/acme/widgets/issues/2', 'nid2', 'open', '[]', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z')",
		].join("; "),
	);

	console.log(`applying ${inbox_migration}`);
	copyFileSync(join(source_dir, inbox_migration), join(migrations_dir, inbox_migration));
	apply();

	const issue_columns = query("SELECT name FROM pragma_table_info('task_issue')").map((r) => r.name);
	check("task_issue.filed_via exists after 0032", issue_columns.includes("filed_via"), issue_columns);
	const tag_columns = query("SELECT name FROM pragma_table_info('task_tag')").map((r) => r.name);
	check("task_tag.added_via exists after 0032", tag_columns.includes("added_via"), tag_columns);
	const installation_columns = query("SELECT name FROM pragma_table_info('github_installation')").map((r) => r.name);
	check(
		"github_installation.claimed_login + membership_checked_at exist after 0032",
		installation_columns.includes("claimed_login") && installation_columns.includes("membership_checked_at"),
		installation_columns,
	);
	const sync_columns = query("SELECT name FROM pragma_table_info('github_repo_sync')").map((r) => r.name);
	check(
		"github_repo_sync private/mirror window/throttle columns exist after 0032",
		sync_columns.includes("private") &&
			sync_columns.includes("mirror_window_start") &&
			sync_columns.includes("mirror_window_count") &&
			sync_columns.includes("throttled_count"),
		sync_columns,
	);

	const preserved = query(
		"SELECT task_id, number, detached_at IS NULL AS active, filed_via IS NULL AS no_filed_via FROM task_issue WHERE repo_id = 555 ORDER BY number",
	);
	check(
		"pre-0032 mirror rows preserved (filed_via NULL, detached_at intact)",
		preserved.length === 2 &&
			preserved.some((r) => r.task_id === "t1" && r.number === 1 && r.active === 1 && r.no_filed_via === 1) &&
			preserved.some((r) => r.task_id === "t2" && r.number === 2 && r.active === 0),
		preserved,
	);

	// AD-22 — detached history coexists with the live mirror for the same
	// (repo_id, number); a second ACTIVE row is refused by the partial index.
	query(
		[
			"INSERT INTO task_issue (task_id, installation_id, repo_id, repo, number, url, node_id, state, labels, synced_at, detached_at) VALUES ('t3', 101, 555, 'acme/widgets', 1, 'https://github.com/acme/widgets/issues/1', 'nid3', 'open', '[]', '2026-01-03T00:00:00.000Z', '2026-01-03T00:00:00.000Z')",
		].join("; "),
	);
	const coexist = query("SELECT COUNT(*) AS n FROM task_issue WHERE repo_id = 555 AND number = 1")[0];
	check("one active + one detached row for (555, 1) coexist", coexist.n === 2, coexist);
	check(
		"a second ACTIVE row for (555, 1) is rejected by the partial unique index",
		rejects(
			"INSERT INTO task_issue (task_id, installation_id, repo_id, repo, number, url, node_id, state, labels, synced_at) VALUES ('t4', 101, 555, 'acme/widgets', 1, 'https://github.com/acme/widgets/issues/1', 'nid4', 'open', '[]', '2026-01-04T00:00:00.000Z')",
		),
	);

	const indexes = query("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'task_issue'");
	const uniq = indexes.find((r) => r.name === "task_issue_active_repo_number_uniq");
	check(
		"task_issue_active_repo_number_uniq exists with the detached_at IS NULL partial predicate",
		typeof uniq?.sql === "string" && /WHERE\s+detached_at\s+IS\s+NULL/i.test(uniq.sql),
		indexes,
	);
	check(
		"task_issue_repo_number_idx exists and the global task_issue_repo_number_uniq is gone",
		indexes.some((r) => r.name === "task_issue_repo_number_idx") &&
			!indexes.some((r) => r.name === "task_issue_repo_number_uniq"),
		indexes,
	);

	query(
		[
			"INSERT INTO tag (id, owner_id, title) VALUES ('tag1', 'u1', 'inbox-auto')",
			"INSERT INTO task_tag (task_id, tag_id) VALUES ('t1', 'tag1')",
			"INSERT INTO github_repo_sync (repo_id, installation_id, repo) VALUES (555, 101, 'acme/widgets')",
		].join("; "),
	);
	const tag_row = query("SELECT added_via FROM task_tag WHERE task_id = 't1'")[0];
	check("task_tag.added_via defaults to 'api' (existing tags fail closed)", tag_row.added_via === "api", tag_row);
	const sync_row = query(
		"SELECT private IS NULL AS private_null, mirror_window_start IS NULL AS window_null, mirror_window_count, throttled_count FROM github_repo_sync WHERE repo_id = 555",
	)[0];
	check(
		"github_repo_sync throttle counters default to 0 and private starts NULL (unknown)",
		sync_row.private_null === 1 &&
			sync_row.window_null === 1 &&
			sync_row.mirror_window_count === 0 &&
			sync_row.throttled_count === 0,
		sync_row,
	);
	const installation_row = query(
		"SELECT claimed_login IS NULL AS login_null, membership_checked_at IS NULL AS checked_null FROM github_installation WHERE installation_id = 101",
	)[0];
	check(
		"github_installation claim-liveness columns start NULL",
		installation_row.login_null === 1 && installation_row.checked_null === 1,
		installation_row,
	);

	const inbox_fk = query("PRAGMA foreign_key_check");
	check("PRAGMA foreign_key_check empty after the inbox seed", inbox_fk.length === 0, inbox_fk);
};

try {
	run();
} catch (e) {
	console.error(e instanceof Error ? e.message : e);
	failures.push("script error");
} finally {
	rmSync(work, { recursive: true, force: true });
}

if (failures.length > 0) {
	console.error(`\n${String(failures.length)} check(s) failed: ${failures.join("; ")}`);
	process.exit(1);
}
console.log("\nall migration checks passed");
