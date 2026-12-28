/** The orchestrator's routes over the in-memory harness, with a GitHub OIDC exchange faked from the repository name. */

import type { OidcSessionClaims, VerifiedOidcClaims } from "@devpad/core/services/pipelines";
import { InMemoryDispatcher } from "@devpad/pipeline-fakes";
import { pipeline_oidc_trust } from "@devpad/schema/database/schema";
import { create_memory_backend, err, ok } from "@f0rbit/corpus";
import { is_bearer_valid, parse_bearer_header } from "../../src/auth";
import { make_routes, type RoutesDeps } from "../../src/routes";
import { build_harness, post_json, seed_user, TEST_ADMIN_TOKEN, TEST_OPERATORS } from "./helpers";

const AUDIENCE = "https://devpad-pipelines.dev-818.workers.dev";
export const STRANGER = "user_stranger";

export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

const claims_for = (repository: string): VerifiedOidcClaims => ({
	iss: "https://token.actions.githubusercontent.com",
	aud: AUDIENCE,
	exp: Math.floor(Date.now() / 1000) + 300,
	iat: Math.floor(Date.now() / 1000),
	sub: `repo:${repository}:ref:refs/heads/main`,
	repository,
	repository_owner: repository.split("/")[0],
	ref: "refs/heads/main",
});

export const setup = async () => {
	const harness = await build_harness();
	const { db, deps } = harness;
	await seed_user(db, STRANGER);
	const sessions = new Map<string, OidcSessionClaims>();
	const dispatcher = new InMemoryDispatcher();
	deps.dispatcher = dispatcher;

	const routes_deps: RoutesDeps & { operators: ReadonlySet<string> } = {
		db,
		operators: TEST_OPERATORS,
		do_router: harness.do_router,
		manifests: { get: async (id) => harness.manifest_for.get(id) ?? null },
		templates: { resolve: async () => harness.template },
		lineage: { previous: async (_pkg, id) => harness.previous_for.get(id) ?? null },
		backend: create_memory_backend(),
		auth: {
			check: async (request) => {
				const header = request.headers.get("authorization");
				if (is_bearer_valid(header, TEST_ADMIN_TOKEN)) return ok({ kind: "admin", reason: "pipelines_token" });
				const claims = sessions.get(parse_bearer_header(header) ?? "");
				if (claims === undefined) return err({ code: "unauthorized", message: "bad token" });
				return ok({ kind: "session", ...claims });
			},
		},
		oidc: {
			verify_oidc: async (jwt) => ok(claims_for(jwt)),
			sign_session: async (claims) => {
				const token = `session-${claims.jti}`;
				sessions.set(token, claims);
				return ok(token);
			},
			verify_session: async () => err({ reason: "unused" }),
		},
	};
	const app = make_routes(() => routes_deps);

	const trust = async (owner_id: string, github_owner: string, id = `trust_${owner_id}_${github_owner}`) => {
		const now = new Date().toISOString();
		await db.insert(pipeline_oidc_trust).values({
			id,
			owner_id,
			github_owner,
			expected_audience: AUDIENCE,
			allowed_actions: ["artifacts:upload", "runs:start", "runs:events", "check:read", "packages:write"],
			created_at: now,
			updated_at: now,
		});
		return id;
	};

	const exchange = (repository: string, package_id?: string) =>
		post_json<{ session_token: string }>(app, "/auth/github-oidc", { jwt: repository, package_id }, {});

	const deployments = async (script: string) => {
		const list = await deps.cf.deployments.list(script);
		return list.ok ? list.value.length : 0;
	};

	return { ...harness, app, sessions, dispatcher, trust, exchange, deployments };
};
