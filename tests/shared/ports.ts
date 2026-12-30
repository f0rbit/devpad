/**
 * The only source of the test ports. Each checkout gets its own block, so two
 * worktrees can run their suites at once; env vars override it (the gate picks a
 * free block and exports it). `bun tests/shared/ports.ts` prints a free block.
 *
 * Node-safe: playwright.config.ts imports this under node.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { connect } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type Ports = { app: number; api: number; stub: number };

export const PORT_ENV = {
	app: "DEVPAD_TEST_APP_PORT",
	api: "DEVPAD_TEST_API_PORT",
	stub: "DEVPAD_TEST_STUB_PORT",
} as const;

// Below the macOS ephemeral range (49152+), clear of 3000-3003, 3793, 4321, 8787 and 9229.
export const FIRST_PORT = 20_000;
export const BLOCK_STRIDE = 4;
export const BLOCK_COUNT = 5_000;
const SEARCH_LIMIT = 50;

export const repo_root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

export const block_index = (root: string): number =>
	createHash("sha256").update(root).digest().readUInt32BE(0) % BLOCK_COUNT;

export const block_ports = (index: number): Ports => {
	const first = FIRST_PORT + (index % BLOCK_COUNT) * BLOCK_STRIDE;
	return { app: first, api: first + 1, stub: first + 2 };
};

const env_port = (env: Record<string, string | undefined>, name: string, fallback: number): number => {
	const raw = env[name];
	if (raw === undefined || raw === "") return fallback;
	const port = Number(raw);
	if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error(`${name} is not a port: ${raw}`);
	return port;
};

export const resolve_ports = (env: Record<string, string | undefined> = process.env, root = repo_root): Ports => {
	const derived = block_ports(block_index(root));
	return {
		app: env_port(env, PORT_ENV.app, derived.app),
		api: env_port(env, PORT_ENV.api, derived.api),
		stub: env_port(env, PORT_ENV.stub, derived.stub),
	};
};

const lsof = (args: string[]): string => {
	const result = spawnSync("lsof", args, { encoding: "utf8" });
	return result.status === 0 ? result.stdout : "";
};

/** The checkout a directory belongs to (a worktree has a `.git` file, a clone a directory). */
const checkout_of = (dir: string): string | null => {
	if (existsSync(join(dir, ".git"))) return dir;
	const parent = dirname(dir);
	return parent === dir ? null : checkout_of(parent);
};

/**
 * Why `port` cannot be used, or null. A listener running from `allow` is accepted
 * (Playwright reusing this checkout's own server).
 */
export const port_conflict = (port: number, allow: string | null = null): string | null => {
	const pid = lsof(["-t", "-nP", `-iTCP:${String(port)}`, "-sTCP:LISTEN"])
		.split("\n")
		.find((line) => line !== "");
	if (pid === undefined) return null;
	const dir = lsof(["-a", "-p", pid, "-d", "cwd", "-Fn"])
		.split("\n")
		.find((line) => line.startsWith("n"))
		?.slice(1);
	if (allow !== null && dir !== undefined && checkout_of(dir) === allow) return null;
	return `test port ${String(port)} is in use by pid ${pid} (${dir ?? "unknown directory"}). Stop it, or override the port with ${Object.values(PORT_ENV).join(" / ")}.`;
};

const accepts = (port: number, host: string): Promise<boolean> =>
	new Promise((done) => {
		const socket = connect({ port, host });
		socket.once("connect", () => {
			socket.destroy();
			done(true);
		});
		socket.once("error", () => {
			done(false);
		});
	});

export const port_busy = async (port: number): Promise<boolean> =>
	(await accepts(port, "127.0.0.1")) || (await accepts(port, "::1"));

/** The first wholly free block at or after `index`, or null after `tries` busy ones. */
export const free_block = async (
	index: number,
	busy: (port: number) => Promise<boolean> = port_busy,
	tries = SEARCH_LIMIT,
): Promise<Ports | null> => {
	if (tries <= 0) return null;
	const ports = block_ports(index);
	const taken = await Promise.all(Object.values(ports).map(busy));
	return taken.includes(true) ? free_block(index + 1, busy, tries - 1) : ports;
};

const print_free_block = async (): Promise<void> => {
	const ports = await free_block(block_index(repo_root));
	if (ports === null) {
		process.stderr.write("no free test port block found\n");
		process.exit(1);
	}
	process.stdout.write(`${String(ports.app)} ${String(ports.api)} ${String(ports.stub)}\n`);
};

if (import.meta.main) await print_free_block();
