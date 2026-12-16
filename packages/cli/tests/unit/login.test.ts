/**
 * devpad-inbox (task 3.2) — `devpad login|logout`: the SecretStore seam
 * (macOS Keychain implementation + in-memory), the argv/ps guarantee (the
 * key travels on stdin, never as an argument), key resolution order
 * (store first, env fallback), and the no-key-on-disk scan.
 */

import { describe, expect, test } from "bun:test";
import { keychain_store, memory_secret_store, resolve_api_key, SECRET_SERVICE, node_runner } from "../../src/login";
import { build_machine_config, write_machine_config } from "../../src/inbox/config";
import { inbox_config_path, inbox_state_path } from "../../src/inbox/paths";
import { memory_fs } from "../../src/inbox/runtime";
import { empty_state, write_state_atomic } from "../../src/inbox/state";

const ACCOUNT = "https://devpad.tools/api/v1";
const KEY = "dp_live_key_abcdefghijklmnop";

describe("memory_secret_store", () => {
	test("set / get / delete round-trip in memory only", () => {
		const store = memory_secret_store(ACCOUNT);
		expect(store.get()).toEqual({ ok: true, value: null });
		expect(store.set(KEY).ok).toBe(true);
		expect(store.get()).toEqual({ ok: true, value: KEY });
		expect(store.delete().ok).toBe(true);
		expect(store.get()).toEqual({ ok: true, value: null });
	});
});

describe("keychain_store (injected runner — never the real Keychain)", () => {
	test("set passes the key on STDIN, never as an argv element", () => {
		const calls: Array<{ cmd: string[]; input?: string }> = [];
		const store = keychain_store(ACCOUNT, (cmd, input) => {
			calls.push({ cmd, input });
			return { exitCode: 0, stdout: "", stderr: "" };
		});
		const written = store.set(KEY);
		expect(written.ok).toBe(true);
		expect(calls).toHaveLength(1);
		const call = calls[0];
		expect(call.cmd).toEqual(["security", "-i"]);
		// the ps guarantee: the key value is nowhere in the command line
		expect(JSON.stringify(call.cmd)).not.toContain(KEY);
		expect(call.input).toBe(`add-generic-password -U -s devpad -a "${ACCOUNT}" -w "${KEY}"\n`);
	});

	test("set refuses a key that could break out of the security command line", () => {
		const calls: string[][] = [];
		const store = keychain_store(ACCOUNT, (cmd) => {
			calls.push(cmd);
			return { exitCode: 0, stdout: "", stderr: "" };
		});
		for (const bad of ['a"b', "a b", "a\\b", "a\nadd-generic-password -s x"]) {
			expect(store.set(bad).ok).toBe(false);
		}
		expect(calls).toHaveLength(0);
	});

	test("set surfaces a security failure (nonzero exit or stderr)", () => {
		const failing = keychain_store(ACCOUNT, () => ({ exitCode: 1, stdout: "", stderr: "denied" }));
		expect(failing.set(KEY).ok).toBe(false);
		const noisy = keychain_store(ACCOUNT, () => ({ exitCode: 0, stdout: "", stderr: "password data for new item:" }));
		expect(noisy.set(KEY).ok).toBe(false);
	});

	test("get returns the stored key from the child's stdout", () => {
		const store = keychain_store(ACCOUNT, () => ({ exitCode: 0, stdout: `${KEY}\n`, stderr: "" }));
		const read = store.get();
		expect(read).toEqual({ ok: true, value: KEY });
	});

	test("security's exit 44 reads as 'no key stored', not an error", () => {
		const store = keychain_store(ACCOUNT, () => ({
			exitCode: 44,
			stdout: "",
			stderr: 'security: SecKeychainSearch... "devpad" could not be found',
		}));
		expect(store.get()).toEqual({ ok: true, value: null });
	});

	test("a real failure surfaces as an error (message only — no key material)", () => {
		const store = keychain_store(ACCOUNT, () => ({
			exitCode: 45,
			stdout: "",
			stderr: "User interaction is not allowed.",
		}));
		const read = store.get();
		expect(!read.ok && read.error.kind === "denied").toBe(true);
	});

	test("delete is idempotent (already-gone reads as success)", () => {
		const store = keychain_store(ACCOUNT, () => ({ exitCode: 44, stdout: "", stderr: "could not be found" }));
		expect(store.delete().ok).toBe(true);
	});
});

describe("node_runner shape", () => {
	test("forwards input and captures stdout/stderr as strings", () => {
		const result = node_runner(["cat"], KEY);
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toBe(KEY);
	});
});

const with_env = (value: string | undefined, run: () => void): void => {
	const previous = process.env.DEVPAD_API_KEY;
	if (value === undefined) delete process.env.DEVPAD_API_KEY;
	else process.env.DEVPAD_API_KEY = value;
	try {
		run();
	} finally {
		if (previous === undefined) delete process.env.DEVPAD_API_KEY;
		else process.env.DEVPAD_API_KEY = previous;
	}
};

describe("resolve_api_key order", () => {
	test("the store wins over the env", () => {
		with_env("dp_env_key", () => {
			const store = memory_secret_store(ACCOUNT, KEY);
			expect(resolve_api_key(ACCOUNT, store)).toBe(KEY);
		});
	});

	test("the env is the fallback when the store is empty", () => {
		with_env("dp_env_key", () => {
			expect(resolve_api_key(ACCOUNT, memory_secret_store(ACCOUNT))).toBe("dp_env_key");
		});
	});

	test("no store value and no env → null (not logged in)", () => {
		with_env(undefined, () => {
			expect(resolve_api_key(ACCOUNT, memory_secret_store(ACCOUNT))).toBeNull();
		});
	});
});

describe("the key is never written to disk outside the SecretStore", () => {
	test("a full config/state write cycle against a temp tree carries no key material", () => {
		// The SecretStore is the ONLY place a key exists; the config and state
		// writers never receive one. Prove it structurally: write a config +
		// state through the real code paths and scan every byte written.
		const fs = memory_fs();
		const store = memory_secret_store(ACCOUNT, KEY);
		const env = { HOME: "/home/u" };
		const config = build_machine_config(
			{ repo_roots: ["/data"], repo_overrides: {}, machine_id: "machine_1" },
			env.HOME,
		);
		expect(config.ok).toBe(true);
		if (!config.ok) return;
		expect(write_machine_config(inbox_config_path(env), config.value, fs).ok).toBe(true);
		expect(write_state_atomic(inbox_state_path(env), empty_state(), fs).ok).toBe(true);
		const scanned = [...fs.files.values()].join("\n");
		expect(scanned.length).toBeGreaterThan(0);
		expect(scanned.includes(KEY)).toBe(false);
		expect(store.value).toBe(KEY);
		expect(store.service).toBe(SECRET_SERVICE);
	});
});
