/**
 * The hardened install claim (devpad-inbox phase 6, AD-3 + AD-23): pending
 * org invites are rejected (L1), the claimant's GitHub login is recorded
 * (`claimed_login`), org claims stamp `membership_checked_at`, the
 * user-to-server token is revoked on EVERY exit — success, typed failure,
 * and revoke failure (L2) — a pre-existing project mapping survives the
 * claim only when `tenant_project` accepts it for the NEW claimant (H3),
 * and a claim for a purged row upserts the row from `installation_get`.
 */

import { describe, expect, test } from "bun:test";
import type { AuthUser } from "@devpad/schema/bindings";
import { github_installation, github_repo_sync, user as user_table } from "@devpad/schema/database/schema";
import type { Database } from "@devpad/schema/database/types";
import { eq } from "drizzle-orm";
import { InMemoryGitHubAppProvider, in_memory_state } from "../app-provider.js";
import { sign_install_state, verify_and_claim, type ClaimInput } from "../install-claim.js";
import { create_test_db, seed_project, seed_user } from "./helpers.js";

const ENCRYPTION_KEY = "install-claim-test-encryption-key";

const devpad_user = async (db: Database, id: string, github_id: number): Promise<AuthUser> => {
	await seed_user(db, { id });
	await db.update(user_table).set({ github_id }).where(eq(user_table.id, id));
	return { id, github_id, name: id, task_view: "list" };
};

let github_user_seq = 0;
let installation_seq = 0;

type ClaimFixture = {
	db: Database;
	provider: InMemoryGitHubAppProvider;
	user: AuthUser;
	code: string;
	installation_id: number;
	org?: string;
};

const seed_claim_fixture = async (
	db: Database,
	options: { github_id: number; login: string; org?: string; role?: string; state?: string },
): Promise<ClaimFixture> => {
	const devpad = await devpad_user(db, `claim_user_${String(++github_user_seq)}`, options.github_id);
	const provider = new InMemoryGitHubAppProvider({ state: in_memory_state() });
	const code = `code_${String(github_user_seq)}`;
	const installation_id = ++installation_seq + 950_000;
	provider.state.users.push({ id: options.github_id, login: options.login });
	provider.state.codes.set(code, options.github_id);
	provider.state.installations.set(installation_id, {
		id: installation_id,
		account:
			options.org === undefined
				? { id: options.github_id, login: options.login, type: "User" }
				: { id: 800_000 + installation_seq, login: options.org, type: "Organization" },
		repository_selection: "all",
		permissions: { issues: "write", contents: "read" },
		suspended_at: null,
	});
	provider.state.installations_by_user.set(options.github_id, [installation_id]);
	if (options.org !== undefined) {
		const roles = provider.state.org_roles.get(options.org) ?? new Map<number, string>();
		roles.set(options.github_id, options.role ?? "admin");
		provider.state.org_roles.set(options.org, roles);
		if (options.state !== undefined) {
			const states = provider.state.org_membership_states.get(options.org) ?? new Map<number, string>();
			states.set(options.github_id, options.state);
			provider.state.org_membership_states.set(options.org, states);
		}
	}
	return { db, provider, user: devpad, code, installation_id, org: options.org };
};

const claim_input = async (fixture: ClaimFixture): Promise<ClaimInput> => {
	const signed = await sign_install_state(ENCRYPTION_KEY, { user_id: fixture.user.id, nonce: "nonce" });
	if (!signed.ok) throw signed.error;
	return {
		state: signed.value.state,
		nonce_cookie: signed.value.nonce,
		session_user: fixture.user,
		code: fixture.code,
		installation_id: String(fixture.installation_id),
		encryption_key: ENCRYPTION_KEY,
	};
};

const claim = async (fixture: ClaimFixture) =>
	verify_and_claim(fixture.db, fixture.provider, await claim_input(fixture));

describe("install claim — AD-23 hardening", () => {
	test("a PENDING org invite is rejected as not_org_admin and leaves no claim", async () => {
		const db = create_test_db();
		const fixture = await seed_claim_fixture(db, {
			github_id: 950_001,
			login: "pending-admin",
			org: "acme",
			state: "pending",
		});

		const result = await claim(fixture);
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.code).toBe("not_org_admin");

		// the pending rejection happens BEFORE any row write — nothing claimed
		const rows = await db
			.select()
			.from(github_installation)
			.where(eq(github_installation.installation_id, fixture.installation_id));
		expect(rows.length).toBe(0);
		// the revoke happens even on this failure path (the token existed)
		expect(fixture.provider.revocations).toHaveLength(1);
	});

	test("a successful org claim records claimed_login, stamps membership_checked_at, and revokes exactly once", async () => {
		const db = create_test_db();
		const fixture = await seed_claim_fixture(db, { github_id: 950_002, login: "admin-b", org: "acme" });

		const result = await claim(fixture);
		expect(result.ok).toBe(true);
		if (!result.ok) throw result.error;

		const rows = await db
			.select()
			.from(github_installation)
			.where(eq(github_installation.installation_id, fixture.installation_id));
		expect(rows[0]?.user_id).toBe(fixture.user.id);
		expect(rows[0]?.claimed_login).toBe("admin-b");
		expect(rows[0]?.membership_checked_at).not.toBeNull();
		expect(fixture.provider.revocations).toEqual([`ghu_${String(950_002)}`]);
	});

	test("a successful USER claim records claimed_login and revokes exactly once", async () => {
		const db = create_test_db();
		const fixture = await seed_claim_fixture(db, { github_id: 950_003, login: "solo" });

		const result = await claim(fixture);
		expect(result.ok).toBe(true);

		const rows = await db
			.select()
			.from(github_installation)
			.where(eq(github_installation.installation_id, fixture.installation_id));
		expect(rows[0]?.claimed_login).toBe("solo");
		// a user-account installation has nothing to re-check
		expect(rows[0]?.membership_checked_at).toBeNull();
		expect(fixture.provider.revocations).toHaveLength(1);
	});

	test("a revoke failure never fails the claim (L2)", async () => {
		const db = create_test_db();
		const fixture = await seed_claim_fixture(db, { github_id: 950_004, login: "solo" });
		class RevocationFailsProvider extends InMemoryGitHubAppProvider {
			async user_token_revoke(): Promise<ReturnType<InMemoryGitHubAppProvider["user_token_revoke"]>> {
				this.calls.push({ method: "user_token_revoke", installation_id: null, url: "/applications/:client_id/token" });
				return { ok: false, error: { kind: "internal", status: 500, message: "revocation service down" } };
			}
		}
		const failing = new RevocationFailsProvider({ state: fixture.provider.state });
		const result = await verify_and_claim(db, failing, await claim_input(fixture));
		expect(result.ok).toBe(true);

		const rows = await db
			.select()
			.from(github_installation)
			.where(eq(github_installation.installation_id, fixture.installation_id));
		expect(rows[0]?.user_id).toBe(fixture.user.id);
	});

	test("B's claim keeps no A project mapping (H3) — and the repo row is re-bound to B's installation", async () => {
		const db = create_test_db();
		// A owns a project mapped onto the repo while A held the claim.
		const owner_a = await seed_user(db, { id: "claim_owner_a" });
		const project_a = await seed_project(db, owner_a.id);
		const fixture = await seed_claim_fixture(db, { github_id: 950_005, login: "claimant-b", org: "acme" });

		// the unclaimed installation row (A's earlier session left it) + the
		// stale mapping
		await db.insert(github_installation).values({
			installation_id: fixture.installation_id,
			user_id: null,
			account_id: 800_000 + (fixture.installation_id - 950_000),
			account_login: "acme",
			account_type: "Organization",
			repository_selection: "all",
			permissions: { issues: "write", contents: "read" },
		});
		await db.insert(github_repo_sync).values({
			repo_id: 8501,
			installation_id: fixture.installation_id,
			repo: "acme/widgets",
			project_id: project_a.id,
		});
		fixture.provider.state.repos.set(fixture.installation_id, [
			{ id: 8501, full_name: "acme/widgets", archived: false, private: true },
		]);

		const result = await claim(fixture);
		expect(result.ok).toBe(true);

		const sync_rows = await db.select().from(github_repo_sync).where(eq(github_repo_sync.repo_id, 8501));
		// tenant_project refuses A's project for B — the mapping dies here,
		// and the `private` fact lands on the row via bind_repo_sync.
		expect(sync_rows[0]?.project_id).toBeNull();
		expect(sync_rows[0]?.private).toBe(true);
		expect(sync_rows[0]?.installation_id).toBe(fixture.installation_id);
	});

	test("a claim for an installation with NO row upserts it from installation_get (purged/unarrived webhook)", async () => {
		const db = create_test_db();
		const fixture = await seed_claim_fixture(db, { github_id: 950_006, login: "solo" });
		// no github_installation row exists (never created, or purged after 7 days)
		const before = await db
			.select()
			.from(github_installation)
			.where(eq(github_installation.installation_id, fixture.installation_id));
		expect(before.length).toBe(0);

		const result = await claim(fixture);
		expect(result.ok).toBe(true);

		const rows = await db
			.select()
			.from(github_installation)
			.where(eq(github_installation.installation_id, fixture.installation_id));
		expect(rows[0]?.user_id).toBe(fixture.user.id);
		expect(rows[0]?.account_login).toBe("solo");
		expect(rows[0]?.account_type).toBe("User");
	});
});
