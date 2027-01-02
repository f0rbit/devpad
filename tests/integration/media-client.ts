import { beforeAll } from "bun:test";
import { ApiClient } from "@devpad/api";
import type { IntegrationContext } from "../shared/base-integration-test";
import { TEST_BASE_URL } from "./setup";
import { mint_key_as_user } from "./user-keys";

/**
 * Media routes accept only `all`/`media` API keys (task 1.5); the shared
 * integration client's key is `devpad`-scoped. Media suites mint an `all`
 * key as the signed-in user and talk to media with it. Register AFTER
 * `setupIntegration()` so the test user exists when this hook runs.
 */
export const setup_media_client = (_t: IntegrationContext): { client: ApiClient } => {
	const media: { client: ApiClient | null } = { client: null };

	beforeAll(async () => {
		media.client = new ApiClient({ api_key: await mint_key_as_user("all"), base_url: TEST_BASE_URL });
	});

	return {
		get client(): ApiClient {
			if (media.client === null) throw new Error("media client used before its beforeAll ran");
			return media.client;
		},
	};
};
