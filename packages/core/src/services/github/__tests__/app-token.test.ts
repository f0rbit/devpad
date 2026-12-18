/**
 * App token minting (devpad-inbox task 1.2). Injected clock + fetch, no
 * network. Covers: JWT claims (RS256, iss, iat −60s, exp +9min, signature
 * verifies against the minting key), the PKCS#1 rejection with the openssl
 * conversion message, exchange error mapping, the token source's per-
 * installation cache (hit + expiry at `expires_at − 5min`), and the OAuth
 * code exchange for the AD-3 user token.
 */

import { beforeEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import {
	app_jwt,
	create_app_token_source,
	evict_installation_token,
	GITHUB_OAUTH_TOKEN_URL,
	mint_installation_token,
	reset_installation_token_cache,
	type AppTokenCredentials,
} from "../app-token";

const START_MS = 1_700_000_000_000;
const APP_ID = "9912";
const INSTALLATION_ID = "4321";

const decode_jwt_part = (part: string): unknown => {
	const text = Buffer.from(part.replaceAll("-", "+").replaceAll("_", "/"), "base64").toString("utf8");
	const parsed: unknown = JSON.parse(text);
	return parsed;
};

const jwt_header_schema = z.object({ alg: z.string(), typ: z.string() });
const jwt_payload_schema = z.object({ iss: z.string(), iat: z.number(), exp: z.number() });

const make_pkcs8_pem = async (): Promise<{ pem: string; public_key: CryptoKey }> => {
	const keypair = await crypto.subtle.generateKey(
		{
			name: "RSASSA-PKCS1-v1_5",
			modulusLength: 2048,
			publicExponent: new Uint8Array([1, 0, 1]),
			hash: "SHA-256",
		},
		true,
		["sign", "verify"],
	);
	if (!("publicKey" in keypair)) throw new Error("expected a CryptoKeyPair");
	const der = await crypto.subtle.exportKey("pkcs8", keypair.privateKey);
	const b64 = btoa(String.fromCharCode(...new Uint8Array(der)));
	return {
		pem: `-----BEGIN PRIVATE KEY-----\n${b64}\n-----END PRIVATE KEY-----`,
		public_key: keypair.publicKey,
	};
};

type FetchRecord = { url: string; method: string; authorization: string | undefined };

const make_fetch = (
	state: { now: number },
	options: { status?: number; body?: unknown } = {},
): { fetch_impl: typeof fetch; records: FetchRecord[]; count: () => number } => {
	const records: FetchRecord[] = [];
	const fetch_impl = (async (url: string | URL | Request, init?: RequestInit) => {
		const headers = new Headers(init?.headers);
		records.push({
			url: String(url),
			method: init?.method ?? "GET",
			authorization: headers.get("authorization") ?? undefined,
		});
		const status = options.status ?? 201;
		const body =
			options.body ??
			JSON.stringify({
				token: `gho_${String(records.length)}`,
				expires_at: new Date(state.now + 600_000).toISOString(),
			});
		return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
	}) as typeof fetch;
	return { fetch_impl, records, count: () => records.length };
};

describe("app_jwt", () => {
	test("signs an RS256 JWT with iat −60s, exp +9min, and the signature verifies", async () => {
		const { pem, public_key } = await make_pkcs8_pem();
		const jwt = await app_jwt(APP_ID, pem, () => START_MS);

		expect(jwt.ok).toBe(true);
		if (!jwt.ok) return;

		const parts = jwt.value.split(".");
		expect(parts).toHaveLength(3);
		if (parts[0] === undefined || parts[1] === undefined || parts[2] === undefined) return;

		const header = jwt_header_schema.parse(decode_jwt_part(parts[0]));
		expect(header.alg).toBe("RS256");
		expect(header.typ).toBe("JWT");

		const payload = jwt_payload_schema.parse(decode_jwt_part(parts[1]));
		const now_s = Math.floor(START_MS / 1000);
		expect(payload.iss).toBe(APP_ID);
		expect(payload.iat).toBe(now_s - 60);
		expect(payload.exp).toBe(now_s + 540);
		expect(payload.exp - now_s).toBeLessThanOrEqual(600);

		const sig_bytes = Buffer.from(parts[2].replaceAll("-", "+").replaceAll("_", "/"), "base64");
		const verified = await crypto.subtle.verify(
			"RSASSA-PKCS1-v1_5",
			public_key,
			new Uint8Array(sig_bytes),
			new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
		);
		expect(verified).toBe(true);
	});

	test("empty app_id is invalid_input before any key parsing", async () => {
		const { pem } = await make_pkcs8_pem();
		const jwt = await app_jwt("", pem, () => START_MS);
		expect(jwt.ok).toBe(false);
		if (!jwt.ok) expect(jwt.error.kind).toBe("invalid_input");
	});
});

describe("mint_installation_token", () => {
	test("exchanges the JWT at the installation access-token endpoint", async () => {
		const { pem } = await make_pkcs8_pem();
		const state = { now: START_MS };
		const { fetch_impl, records } = make_fetch(state);

		const minted = await mint_installation_token(APP_ID, pem, INSTALLATION_ID, () => state.now, fetch_impl);

		expect(minted.ok).toBe(true);
		if (!minted.ok) return;
		expect(minted.value.token).toBe("gho_1");
		expect(minted.value.usable_until_ms).toBe(state.now + 600_000 - 300_000);

		expect(records).toHaveLength(1);
		expect(records[0]?.url).toBe(`https://api.github.com/app/installations/${INSTALLATION_ID}/access_tokens`);
		expect(records[0]?.method).toBe("POST");
		expect(records[0]?.authorization?.startsWith("Bearer ")).toBe(true);
	});

	test("rejects a PKCS#1 key with a typed error naming the openssl conversion", async () => {
		const pem = "-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----";
		const { fetch_impl } = make_fetch({ now: START_MS });

		const minted = await mint_installation_token(APP_ID, pem, INSTALLATION_ID, () => START_MS, fetch_impl);

		expect(minted.ok).toBe(false);
		if (minted.ok) return;
		expect(minted.error.kind).toBe("invalid_key");
		if (minted.error.kind !== "invalid_key") return;
		expect(minted.error.message).toContain("openssl pkcs8 -topk8 -nocrypt");
	});

	test("rejects a non-PKCS#8 PEM", async () => {
		const { fetch_impl } = make_fetch({ now: START_MS });

		const minted = await mint_installation_token(APP_ID, "not a pem", INSTALLATION_ID, () => START_MS, fetch_impl);

		expect(minted.ok).toBe(false);
		if (!minted.ok) expect(minted.error.kind).toBe("invalid_key");
	});

	test("non-numeric installation_id is invalid_input before any fetch", async () => {
		const { pem } = await make_pkcs8_pem();
		const { fetch_impl, records } = make_fetch({ now: START_MS });

		const bad = await mint_installation_token(APP_ID, pem, "not-numeric", () => START_MS, fetch_impl);
		expect(bad.ok).toBe(false);
		if (!bad.ok) expect(bad.error.kind).toBe("invalid_input");
		expect(records).toHaveLength(0);
	});

	test("a 401 exchange maps to upstream_error/unauthorized; a 404 to not_found", async () => {
		const { pem } = await make_pkcs8_pem();

		const unauthorized = await mint_installation_token(
			APP_ID,
			pem,
			INSTALLATION_ID,
			() => START_MS,
			make_fetch({ now: START_MS }, { status: 401, body: JSON.stringify({ message: "Bad credentials" }) }).fetch_impl,
		);
		expect(unauthorized.ok).toBe(false);
		if (!unauthorized.ok && unauthorized.error.kind === "upstream_error") {
			expect(unauthorized.error.cause.kind).toBe("unauthorized");
		}

		const not_found = await mint_installation_token(
			APP_ID,
			pem,
			INSTALLATION_ID,
			() => START_MS,
			make_fetch({ now: START_MS }, { status: 404, body: JSON.stringify({ message: "Not Found" }) }).fetch_impl,
		);
		expect(not_found.ok).toBe(false);
		if (!not_found.ok && not_found.error.kind === "upstream_error") {
			expect(not_found.error.cause.kind).toBe("not_found");
		}
	});

	test("a 429 exchange maps to rate_limited with the Retry-After header", async () => {
		const { pem } = await make_pkcs8_pem();
		const rate_fetch = (async () =>
			new Response(JSON.stringify({ message: "API rate limit exceeded" }), {
				status: 429,
				headers: { "retry-after": "61" },
			})) as typeof fetch;

		const minted = await mint_installation_token(APP_ID, pem, INSTALLATION_ID, () => START_MS, rate_fetch);

		expect(minted.ok).toBe(false);
		if (!minted.ok && minted.error.kind === "upstream_error") {
			expect(minted.error.cause.kind).toBe("rate_limited");
			if (minted.error.cause.kind === "rate_limited") expect(minted.error.cause.retry_after).toBe(61);
		}
	});

	test("a garbage expires_at never caches the token (usable_until_ms 0)", async () => {
		const { pem } = await make_pkcs8_pem();
		const { fetch_impl } = make_fetch(
			{ now: START_MS },
			{ body: JSON.stringify({ token: "gho_x", expires_at: "not-a-date" }) },
		);

		const minted = await mint_installation_token(APP_ID, pem, INSTALLATION_ID, () => START_MS, fetch_impl);

		expect(minted.ok).toBe(true);
		if (!minted.ok) return;
		expect(minted.value.usable_until_ms).toBe(0);
	});
});

const credentials_for = (pem: string, overrides: Partial<AppTokenCredentials> = {}): AppTokenCredentials => ({
	app_id: APP_ID,
	private_key: pem,
	client_id: "client-id-value",
	client_secret: "client-secret-value",
	...overrides,
});

describe("create_app_token_source (module-scope cache, task 6.3 L5)", () => {
	// The token cache now lives at MODULE scope, keyed by installation id and
	// shared across source instances — every mint-counting test must start
	// from an empty cache.
	beforeEach(() => {
		reset_installation_token_cache();
	});

	test("caches a token until expires_at − 5min, then mints again — per installation", async () => {
		const { pem } = await make_pkcs8_pem();
		const state = { now: START_MS };
		const { fetch_impl, records, count } = make_fetch(state);
		const source = create_app_token_source(credentials_for(pem), { fetch_impl, clock: () => state.now });

		const first = await source.installation_token(INSTALLATION_ID);
		expect(first.ok).toBe(true);
		if (!first.ok) return;
		expect(first.value).toBe("gho_1");
		expect(count()).toBe(1);

		// Well before the 5-min margin: cached, no new fetch.
		state.now += 60_000;
		const cached = await source.installation_token(INSTALLATION_ID);
		expect(cached.ok).toBe(true);
		if (!cached.ok) return;
		expect(cached.value).toBe("gho_1");
		expect(count()).toBe(1);

		// Exactly on the boundary: expired (a hit requires usable_until > now).
		state.now += 240_000;
		const refreshed = await source.installation_token(INSTALLATION_ID);
		expect(refreshed.ok).toBe(true);
		if (!refreshed.ok) return;
		expect(refreshed.value).toBe("gho_2");
		expect(count()).toBe(2);

		// A SECOND installation has its own slot — the first's fresh token is
		// not reused across installations (the vault version had one slot).
		const second = await source.installation_token("8765");
		expect(second.ok).toBe(true);
		if (!second.ok) return;
		expect(second.value).toBe("gho_3");
		expect(records.at(-1)?.url).toBe("https://api.github.com/app/installations/8765/access_tokens");
		expect(count()).toBe(3);

		// And the first installation still hits its own cache afterwards.
		const first_again = await source.installation_token(INSTALLATION_ID);
		expect(first_again.ok).toBe(true);
		if (!first_again.ok) return;
		expect(first_again.value).toBe("gho_2");
		expect(count()).toBe(3);
	});

	test("a token is minted once across two source instances in the same isolate (L5)", async () => {
		const { pem } = await make_pkcs8_pem();
		const state = { now: START_MS };
		const { fetch_impl, count } = make_fetch(state);

		const first = create_app_token_source(credentials_for(pem), { fetch_impl, clock: () => state.now });
		const second = create_app_token_source(credentials_for(pem), { fetch_impl, clock: () => state.now });

		const a = await first.installation_token(INSTALLATION_ID);
		expect(a.ok).toBe(true);
		if (!a.ok) return;
		const b = await second.installation_token(INSTALLATION_ID);
		expect(b.ok).toBe(true);
		if (!b.ok) return;

		// One mint, two instances — the module-scope cache is shared.
		expect(count()).toBe(1);
		expect(b.value).toBe("gho_1");
	});

	test("evict_installation_token forces the next call to mint again", async () => {
		const { pem } = await make_pkcs8_pem();
		const state = { now: START_MS };
		const { fetch_impl, count } = make_fetch(state);
		const source = create_app_token_source(credentials_for(pem), { fetch_impl, clock: () => state.now });

		const first = await source.installation_token(INSTALLATION_ID);
		if (!first.ok) throw first.error;
		expect(count()).toBe(1);

		evict_installation_token(INSTALLATION_ID);
		const second = await source.installation_token(INSTALLATION_ID);
		if (!second.ok) throw second.error;
		expect(count()).toBe(2);
		expect(second.value).not.toBe(first.value);
	});

	test("missing secret / bad vars give typed not_configured with zero fetches", async () => {
		const { pem } = await make_pkcs8_pem();
		const state = { now: START_MS };
		const { fetch_impl, count } = make_fetch(state);
		const source = create_app_token_source(credentials_for(pem), { fetch_impl, clock: () => state.now });

		const no_secret = await create_app_token_source(credentials_for(pem, { private_key: "" }), {
			fetch_impl,
			clock: () => state.now,
		}).installation_token(INSTALLATION_ID);
		expect(no_secret.ok).toBe(false);
		if (!no_secret.ok) expect(no_secret.error.kind).toBe("not_configured");

		const no_app_id = await create_app_token_source(credentials_for(pem, { app_id: "" }), {
			fetch_impl,
			clock: () => state.now,
		}).installation_token(INSTALLATION_ID);
		expect(no_app_id.ok).toBe(false);
		if (!no_app_id.ok) expect(no_app_id.error.kind).toBe("not_configured");

		const bad_installation = await source.installation_token("abc");
		expect(bad_installation.ok).toBe(false);
		if (!bad_installation.ok) expect(bad_installation.error.kind).toBe("invalid_input");

		expect(count()).toBe(0);
	});

	test("user_token_from_code exchanges the code with the App's client credentials", async () => {
		const { pem } = await make_pkcs8_pem();
		const state = { now: START_MS };
		const records: Array<{ url: string; body: unknown }> = [];
		const fetch_impl = (async (url: string | URL | Request, init?: RequestInit) => {
			records.push({ url: String(url), body: init?.body });
			return new Response(JSON.stringify({ access_token: "ghu_user_token", token_type: "bearer", scope: "" }), {
				status: 200,
			});
		}) as typeof fetch;
		const source = create_app_token_source(credentials_for(pem), { fetch_impl, clock: () => state.now });

		const token = await source.user_token_from_code("oauth-code-123");

		expect(token.ok).toBe(true);
		if (!token.ok) return;
		expect(token.value).toBe("ghu_user_token");
		expect(records).toHaveLength(1);
		expect(records[0]?.url).toBe(GITHUB_OAUTH_TOKEN_URL);
		const body: unknown = JSON.parse(String(records[0]?.body));
		const sent = z.object({ client_id: z.string(), client_secret: z.string(), code: z.string() }).parse(body);
		expect(sent).toEqual({
			client_id: "client-id-value",
			client_secret: "client-secret-value",
			code: "oauth-code-123",
		});
	});

	test("missing client credentials and empty code are typed errors with zero fetches", async () => {
		const { pem } = await make_pkcs8_pem();
		const { fetch_impl, count } = make_fetch({ now: START_MS });

		const no_client = await create_app_token_source(credentials_for(pem, { client_id: "", client_secret: "" }), {
			fetch_impl,
			clock: () => START_MS,
		}).user_token_from_code("code");
		expect(no_client.ok).toBe(false);
		if (!no_client.ok) expect(no_client.error.kind).toBe("not_configured");

		const empty_code = await create_app_token_source(credentials_for(pem), {
			fetch_impl,
			clock: () => START_MS,
		}).user_token_from_code("");
		expect(empty_code.ok).toBe(false);
		if (!empty_code.ok) expect(empty_code.error.kind).toBe("invalid_input");

		expect(count()).toBe(0);
	});
});
