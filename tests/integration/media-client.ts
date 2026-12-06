import { beforeAll } from "bun:test";
import { ApiClient } from "@devpad/api";
import type { IntegrationContext } from "../shared/base-integration-test";
import { TEST_BASE_URL } from "./setup";

/**
 * Media routes accept only `all`/`media` API keys (task 1.5); the shared
 * integration client's key is `devpad`-scoped. Media suites mint an `all`
 * key through the shared client and talk to media with it. Register AFTER
 * `setupIntegration()` so the shared client exists when this hook runs.
 */
export const setup_media_client = (t: IntegrationContext): { client: ApiClient } => {
	const media: { client: ApiClient | null } = { client: null };

	beforeAll(async () => {
		const minted = await t.client.auth.keys.create({ name: "media-integration", scope: "all" });
		if (!minted.ok) throw new Error(`mint media key failed: ${minted.error.message}`);
		media.client = new ApiClient({ api_key: minted.value.key.raw_key, base_url: TEST_BASE_URL });
	});

	return {
		get client(): ApiClient {
			if (media.client === null) throw new Error("media client used before its beforeAll ran");
			return media.client;
		},
	};
};
