/**
 * @module @devpad/cli/login
 *
 * devpad-inbox (task 3.2, AD-15) — `devpad login` / `devpad logout`.
 *
 * The API key lives ONLY in the SecretStore. The macOS implementation is
 * the Keychain (`security add-generic-password -U -s devpad -a <api_url>`).
 *
 * HOW THE KEY STAYS OUT OF `ps`: the key is written to the child process's
 * STDIN (`security -i` reads its commands from stdin; plain `-w` would
 * prompt on the TTY and ignore it) — it never appears as an argv element,
 * so it is invisible in `ps`/`psww` output. Reads print the key on the child's
 * stdout. An in-memory store exists for tests and programmatic use.
 *
 * Every CLI command resolves its key through `resolve_api_key`: store
 * first, then the `DEVPAD_API_KEY` env fallback.
 */

import { spawnSync } from "node:child_process";
import { ApiClient } from "@devpad/api";
import { err, ok, type Result } from "@f0rbit/corpus";
import type { Command } from "commander";
import { log_diag } from "./printer.js";
import { write_stdout } from "./inbox/deps.js";
import { real_runner, type Runner } from "./inbox/runtime.js";

export const SECRET_SERVICE = "devpad";
export const DEFAULT_BASE_URL = "https://devpad.tools/api/v1";
export const ACCOUNT_URL = "https://devpad.tools/account";

/* ─── SecretStore ─────────────────────────────────────────────────── */

export type SecretError = { kind: "unavailable" | "denied" | "not_found" | "io"; message: string };

export type SecretStore = {
	/** e.g. "devpad" */
	service: string;
	/** The store's account key — the CLI's base URL. */
	account: string;
	get: () => Result<string | null, SecretError>;
	set: (key: string) => Result<void, SecretError>;
	delete: () => Result<void, SecretError>;
};

export const secret_error = (kind: SecretError["kind"], message: string): SecretError => ({ kind, message });

/** Test / programmatic stand-in: holds the key in memory only. */
export const memory_secret_store = (
	account: string,
	initial: string | null = null,
): SecretStore & { readonly value: string | null } => {
	let value: string | null = initial;
	return {
		service: SECRET_SERVICE,
		account,
		get value() {
			return value;
		},
		get: () => ok(value),
		set: (key) => {
			value = key;
			return ok(undefined);
		},
		delete: () => {
			value = null;
			return ok(undefined);
		},
	};
};

/**
 * macOS Keychain. The child's stdin carries the password on writes; the
 * key never appears in argv, so it cannot leak through `ps`.
 * `security find-generic-password` exits 44 when the item is absent —
 * that is a clean "no key stored", not an error.
 */
/** No whitespace, quotes, backslashes or control characters: the value is embedded in a `security -i` command line. */
const SAFE_KEYCHAIN_VALUE = /^[\x21\x23-\x5b\x5d-\x7e]+$/;

export const keychain_store = (account: string, runner: KeychainRunner): SecretStore => ({
	service: SECRET_SERVICE,
	account,
	get: () => {
		const read = runner(["security", "find-generic-password", "-s", SECRET_SERVICE, "-a", account, "-w"]);
		if (read.exitCode === 0) return ok(read.stdout.replace(/\n$/, ""));
		if (read.exitCode === 44 || read.stderr.includes("could not be found")) return ok(null);
		return err(secret_error("denied", `keychain read failed (${String(read.exitCode)}): ${read.stderr.trim()}`));
	},
	set: (key) => {
		// `security add-generic-password -w` with no value prompts on the TTY and ignores stdin, and
		// `-w <value>` puts the key in argv. `security -i` reads its COMMANDS from stdin, so the key
		// is only ever on the child's stdin — `ps` shows just `security -i`.
		if (!SAFE_KEYCHAIN_VALUE.test(key) || !SAFE_KEYCHAIN_VALUE.test(account)) {
			return err(
				secret_error("io", "the API key or base URL contains characters the keychain command cannot carry safely"),
			);
		}
		const command = `add-generic-password -U -s ${SECRET_SERVICE} -a "${account}" -w "${key}"\n`;
		const written = runner(["security", "-i"], command);
		if (written.exitCode === 0 && written.stderr.trim() === "") return ok(undefined);
		return err(secret_error("denied", `keychain write failed (${String(written.exitCode)}): ${written.stderr.trim()}`));
	},
	delete: () => {
		const removed = runner(["security", "delete-generic-password", "-s", SECRET_SERVICE, "-a", account]);
		if (removed.exitCode === 0 || removed.stderr.includes("could not be found")) return ok(undefined);
		return err(secret_error("io", `keychain delete failed (${String(removed.exitCode)}): ${removed.stderr.trim()}`));
	},
});

/**
 * The keychain runner: node's `spawnSync` carries the password through its
 * `input` option — the child's STDIN, never an argv element, so the key is
 * invisible in `ps` output. Injected in tests; the real one is below.
 */
export type KeychainRunner = (cmd: string[], input?: string) => { exitCode: number; stdout: string; stderr: string };

export const node_runner: KeychainRunner = (cmd, input) => {
	const spawned = spawnSync(cmd[0] ?? "", cmd.slice(1), { input, encoding: "utf8" });
	// A command that never started has no output streams, whatever the types say.
	if (spawned.error !== undefined) return { exitCode: 127, stdout: "", stderr: spawned.error.message };
	return {
		exitCode: spawned.status ?? 1,
		stdout: spawned.stdout,
		stderr: spawned.stderr,
	};
};

/* ─── key resolution (every CLI command) ──────────────────────────── */

const env_api_key = (): string | null => {
	const value = process.env.DEVPAD_API_KEY;
	return value === undefined || value === "" ? null : value;
};

/** Store first, `DEVPAD_API_KEY` env second. Null = not logged in. */
export const resolve_api_key = (
	base_url: string,
	store: SecretStore = keychain_store(base_url, node_runner),
): string | null => {
	const from_store = store.get();
	if (from_store.ok && from_store.value !== null && from_store.value !== "") return from_store.value;
	return env_api_key();
};

/* ─── browser open ────────────────────────────────────────────────── */

export const open_url = (url: string, runner: Runner): Result<void, string> => {
	const opener = process.platform === "darwin" ? "open" : "xdg-open";
	const opened = runner([opener, url]);
	if (opened.exitCode === 0) return ok(undefined);
	return err(`could not open ${url} - open it in a browser`);
};

/* ─── commands ────────────────────────────────────────────────────── */

export type LoginDeps = {
	/** Real: Keychain. */
	store_for: (base_url: string) => SecretStore;
	runner: Runner;
};

export const login_deps = (): LoginDeps => ({
	store_for: (base_url) => keychain_store(base_url, node_runner),
	runner: real_runner,
});

const read_line = async (prompt_text: string): Promise<string> => {
	const answer = prompt(prompt_text);
	return answer === null ? "" : answer;
};

const key_from = async (flags: { key?: string }): Promise<string | null> => {
	if (flags.key !== undefined && flags.key.trim() !== "") return flags.key.trim();
	if (!process.stdin.isTTY) {
		const piped = await new Response(Bun.stdin.stream()).text();
		const trimmed = piped.trim();
		return trimmed === "" ? null : trimmed;
	}
	return read_line("paste your devpad API key: ");
};

export const verify_key = async (
	key: string,
	base_url: string,
): Promise<Result<{ id: string; name: string | null }, string>> => {
	const client = new ApiClient({ api_key: key, base_url });
	const me = await client.user.me();
	if (!me.ok) {
		const reason = me.error.status_code === 401 ? "the key was rejected (401)" : me.error.message;
		return err(`key verification failed: ${reason}`);
	}
	return ok({ id: me.value.id, name: me.value.name });
};

export const run_login = async (flags: { key?: string; baseUrl?: string }, deps: LoginDeps): Promise<number> => {
	const base_url = flags.baseUrl ?? DEFAULT_BASE_URL;
	write_stdout(`opening ${ACCOUNT_URL} - create an API key, then paste it here`);
	const opened = open_url(ACCOUNT_URL, deps.runner);
	if (!opened.ok) log_diag(`login: ${opened.error}`);

	const key = await key_from(flags);
	if (key === null) {
		log_diag("login: no API key given - set DEVPAD_API_KEY or paste a key");
		return 1;
	}

	const verified = await verify_key(key, base_url);
	if (!verified.ok) {
		log_diag(`login: ${verified.error}`);
		return 1;
	}

	const stored = deps.store_for(base_url).set(key);
	if (!stored.ok) {
		log_diag(`login: ${stored.error.message}`);
		return 1;
	}
	const who = verified.value.name === null ? verified.value.id : `${verified.value.name} (${verified.value.id})`;
	write_stdout(`logged in as ${who}`);
	write_stdout(
		`key stored in the ${process.platform === "darwin" ? "macOS Keychain" : "SecretStore"} (service ${SECRET_SERVICE}, account ${base_url})`,
	);
	kickstart_daemon(deps.runner);
	return 0;
};

export const run_logout = async (flags: { baseUrl?: string }, deps: LoginDeps): Promise<number> => {
	const base_url = flags.baseUrl ?? DEFAULT_BASE_URL;
	const removed = deps.store_for(base_url).delete();
	if (!removed.ok) {
		log_diag(`logout: ${removed.error.message}`);
		return 1;
	}
	write_stdout("logged out - the stored key was removed");
	return 0;
};

/** Best-effort: a running daemon that just lost its key is restarted after login. */
const kickstart_daemon = (runner: Runner): void => {
	runner(["launchctl", "start", "tools.devpad.inbox.daemon"]);
};

export function register_login_commands(program: Command, deps: LoginDeps = login_deps()): void {
	program
		.command("login")
		.description("store a devpad API key (opens devpad.tools/account; --key or stdin accepted)")
		.option("--key <key>", "the API key (else stdin when piped, else a prompt)")
		.option("--base-url <url>", "devpad API base URL", DEFAULT_BASE_URL)
		.action(async (flags: { key?: string; baseUrl?: string }) => {
			const code = await run_login(flags, deps);
			if (code !== 0) process.exit(code);
		});

	program
		.command("logout")
		.description("remove the stored API key")
		.option("--base-url <url>", "devpad API base URL", DEFAULT_BASE_URL)
		.action(async (flags: { baseUrl?: string }) => {
			const code = await run_logout(flags, deps);
			if (code !== 0) process.exit(code);
		});
}
