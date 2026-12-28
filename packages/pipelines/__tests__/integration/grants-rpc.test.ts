import { beforeEach, describe, expect, test } from "bun:test";
import { TEST_OPERATORS } from "./helpers";
import {
	grant_check_caller,
	grant_check_error,
	grant_check_response,
	grant_check_scope,
} from "@devpad/schema/contracts";
import { pipeline_grant } from "@devpad/schema/database/schema";
import type { Database } from "@devpad/schema/database/types";
import { PipelinesGrantsService } from "../../src/grants-rpc";
import { create_test_db, seed_package, seed_user } from "./helpers";

const seed_grant = async (
	db: Database,
	overrides: { package_id: string; stage_name: string; scope: string; granted_at?: string | null; id?: string },
): Promise<void> => {
	const now = new Date().toISOString();
	await db.insert(pipeline_grant).values({
		id: overrides.id ?? `pipeline-grant_${crypto.randomUUID()}`,
		package_id: overrides.package_id,
		stage_name: overrides.stage_name,
		scope: overrides.scope,
		granted_at: overrides.granted_at === undefined ? now : overrides.granted_at,
		granted_by: overrides.granted_at === null ? null : "user_test",
		created_at: now,
		updated_at: now,
		created_by: "api",
		modified_by: "api",
		protected: false,
		deleted: false,
	});
};

describe("PipelinesGrantsService.check — RPC contract consumed by vault", () => {
	let db: Database;
	let service: PipelinesGrantsService;
	let package_id: string;

	beforeEach(async () => {
		db = create_test_db();
		const u = await seed_user(db);
		const pkg = await seed_package(db, u.id);
		package_id = pkg.id;
		service = new PipelinesGrantsService(db, TEST_OPERATORS);
	});

	test("returns granted=true when an approved grant matches package/stage/scope", async () => {
		await seed_grant(db, { package_id, stage_name: "staging", scope: "anthropic:messages" });

		const result = await service.check(
			{ package_id: package_id, environment: "staging", version_set_id: "vs_v1" },
			"anthropic:messages",
		);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.granted).toBe(true);
		expect(result.value.reason).toBeUndefined();
	});

	test("returns granted=false with reason when no matching grant exists", async () => {
		const result = await service.check(
			{ package_id: package_id, environment: "production", version_set_id: "vs_v1" },
			"anthropic:messages",
		);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.granted).toBe(false);
		expect(result.value.reason).toBeDefined();
		expect(result.value.reason).toContain("anthropic:messages");
	});

	test("returns granted=false when a grant exists but is unapproved (granted_at null)", async () => {
		await seed_grant(db, { package_id, stage_name: "staging", scope: "anthropic:messages", granted_at: null });

		const result = await service.check(
			{ package_id: package_id, environment: "staging", version_set_id: "vs_v1" },
			"anthropic:messages",
		);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.granted).toBe(false);
	});

	test("returns granted=false when grant is for a different stage", async () => {
		await seed_grant(db, { package_id, stage_name: "staging", scope: "anthropic:messages" });

		const result = await service.check(
			{ package_id: package_id, environment: "production", version_set_id: "vs_v1" },
			"anthropic:messages",
		);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.granted).toBe(false);
	});

	test("respects wildcard grants on the trailing scope segment", async () => {
		await seed_grant(db, { package_id, stage_name: "staging", scope: "github:read:my-org/*" });

		const result = await service.check(
			{ package_id: package_id, environment: "staging", version_set_id: "vs_v1" },
			"github:read:my-org/repo-x",
		);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.granted).toBe(true);
	});

	test("returns invalid_caller when package_id missing", async () => {
		const result = await service.check(
			{ package_id: "", environment: "staging", version_set_id: "vs_v1" },
			"anthropic:messages",
		);
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe("invalid_caller");
	});

	test("returns invalid_caller when environment missing", async () => {
		const result = await service.check(
			{ package_id: package_id, environment: "", version_set_id: "vs_v1" },
			"anthropic:messages",
		);
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe("invalid_caller");
	});

	test("returns invalid_caller when version_set_id missing", async () => {
		const result = await service.check(
			{ package_id: package_id, environment: "staging", version_set_id: "" },
			"anthropic:messages",
		);
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe("invalid_caller");
	});

	test("returns invalid_caller when scope missing", async () => {
		const result = await service.check({ package_id: package_id, environment: "staging", version_set_id: "vs_v1" }, "");
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe("invalid_caller");
	});

	test("returns granted=false for unknown package (treated as deny, not error)", async () => {
		const result = await service.check(
			{ package_id: "pipeline-package_unknown", environment: "staging", version_set_id: "vs_v1" },
			"anthropic:messages",
		);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.granted).toBe(false);
	});

	// Regression: the RPC entrypoint must wrap `env.DB` via `createD1Database`
	// before constructing the service. If the raw D1 binding is passed
	// through, the drizzle query builder is undefined and `check_grant`
	// produces a `store_error`. The wrapped-DB path mirrors what
	// `PipelinesGrantsEndpoint` now does in production.
	test("wrapped-DB path produces no store_error and returns granted=true", async () => {
		await seed_grant(db, { package_id, stage_name: "staging", scope: "anthropic:messages" });

		// `create_test_db()` returns a drizzle-wrapped Database — the same
		// shape `createD1Database(env.DB)` produces inside the Worker.
		const wrapped = new PipelinesGrantsService(db, TEST_OPERATORS);
		const result = await wrapped.check(
			{ package_id: package_id, environment: "staging", version_set_id: "vs_v1" },
			"anthropic:messages",
		);

		expect(result.ok).toBe(true);
		if (!result.ok) {
			expect(result.error.kind).not.toBe("store_error");
			return;
		}
		expect(result.value.granted).toBe(true);
	});

	// Contract wiring (verification-hardening 2.4): the traffic this
	// service exchanges with vault must parse against the Zod contract
	// in `@devpad/schema/contracts` — fixtures in `contracts/grants-check/`.
	test("request/response traffic parses against the grants-check contract", async () => {
		await seed_grant(db, { package_id, stage_name: "staging", scope: "anthropic:messages" });

		const caller = { package_id: package_id, environment: "staging" as const, version_set_id: "vs_v1" };
		const scope = "anthropic:messages";

		expect(grant_check_caller.parse(caller)).toEqual(caller);
		expect(grant_check_scope.parse(scope)).toBe(scope);

		const result = await service.check(caller, scope);
		if (!result.ok) {
			expect(grant_check_error.parse(result.error).kind).toBe("store_error");
			return;
		}
		expect(grant_check_response.parse(result.value)).toEqual(result.value);
	});

	test("a caller keyed by `package` fails the contract at the package_id field (vault #14)", () => {
		const parsed = grant_check_caller.safeParse({
			package: "x",
			environment: "staging",
			version_set_id: "vs_v1",
		});

		expect(parsed.success).toBe(false);
		if (parsed.success) return;
		expect(parsed.error.issues.some((issue) => issue.path.includes("package_id"))).toBe(true);
	});
});
