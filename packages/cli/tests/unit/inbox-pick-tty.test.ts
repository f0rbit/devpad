/**
 * `devpad inbox pick` on a real pseudo-terminal: the raw-mode key reading the in-memory terminal
 * cannot cover (the popup must stay open, then the process must actually exit).
 */

import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { empty_state } from "../../src/inbox/state";
import { unblocked_item } from "./inbox-fixtures";

const ENTRY = path.join(import.meta.dir, "../../src/index.ts");
const ESC = String.fromCodePoint(0x1b);
// fzf asks for the cursor position at startup and ignores keys until answered
const CURSOR_QUERY = `${ESC}[6n`;

type Pty = {
	seen: (text: string) => Promise<void>;
	type: (keys: string) => void;
	exited: Promise<number>;
	running: () => boolean;
	write_state: (contents: string) => Promise<void>;
};

const with_pick = async (
	state: string,
	env: Record<string, string>,
	run: (pty: Pty) => Promise<void>,
): Promise<void> => {
	const dir = await mkdtemp(path.join(tmpdir(), "devpad-inbox-tty-"));
	const file = path.join(dir, "devpad", "inbox.json");
	await mkdir(path.dirname(file), { recursive: true });
	const config = path.join(dir, ".config", "devpad", "inbox.json");
	await mkdir(path.dirname(config), { recursive: true });
	await writeFile(config, JSON.stringify({ version: 1, repo_roots: [dir], machine_id: "tty-test" }));
	await writeFile(file, state);
	let output = "";
	const child = Bun.spawn([process.execPath, ENTRY, "inbox", "pick"], {
		env: { PATH: path.dirname(process.execPath), HOME: dir, XDG_STATE_HOME: dir, TERM: "xterm-256color", ...env },
		terminal: {
			cols: 100,
			rows: 30,
			data: (terminal, chunk: Uint8Array) => {
				const text = new TextDecoder().decode(chunk);
				output += text;
				if (text.includes(CURSOR_QUERY)) terminal.write(`${ESC}[1;1R`);
			},
		},
	});
	const seen = async (text: string): Promise<void> => {
		if (output.includes(text)) return;
		await Bun.sleep(20);
		return seen(text);
	};
	await run({
		seen,
		type: (keys) => {
			child.terminal?.write(keys);
		},
		exited: child.exited,
		running: () => child.exitCode === null,
		write_state: (contents) => writeFile(file, contents),
	}).finally(async () => {
		child.kill();
		await rm(dir, { recursive: true, force: true });
	});
};

const empty = JSON.stringify(empty_state());
const with_item = JSON.stringify({ ...empty_state(), items: [unblocked_item()] });

describe("inbox pick on a pseudo-terminal", () => {
	test("the empty screen stays open until q, then the process exits 0", async () => {
		await with_pick(empty, {}, async (pty) => {
			await pty.seen("q to close");
			await Bun.sleep(300);
			expect(pty.running()).toBe(true);
			pty.type("q");
			expect(await pty.exited).toBe(0);
		});
	}, 15_000);

	test("a failure is held on screen until a key, then exits 1", async () => {
		await with_pick("{not json", {}, async (pty) => {
			await pty.seen("press any key to close");
			await Bun.sleep(300);
			expect(pty.running()).toBe(true);
			pty.type("x");
			expect(await pty.exited).toBe(1);
		});
	}, 15_000);

	test("items arriving reach the numbered prompt, which still reads the keyboard", async () => {
		await with_pick(empty, {}, async (pty) => {
			await pty.seen("q to close");
			await pty.write_state(with_item);
			await pty.seen("pick - <n> open");
			pty.type("q\r");
			expect(await pty.exited).toBe(0);
		});
	}, 15_000);

	test("dismissing with no API key holds the reason on screen instead of exiting", async () => {
		// PATH has no `security`, and the base URL matches no stored account, so there is no key.
		const env = { DEVPAD_BASE_URL: "https://devpad.test.invalid/api/v1" };
		await with_pick(with_item, env, async (pty) => {
			await pty.seen("pick - <n> open");
			pty.type("d1\r");
			await pty.seen("no devpad API key found");
			await pty.seen("press any key to close");
			expect(pty.running()).toBe(true);
			pty.type("x");
			expect(await pty.exited).toBe(1);
		});
	}, 15_000);

	const fzf = Bun.which("fzf");
	test.skipIf(fzf === null)(
		"items arriving hand the keyboard over to fzf",
		async () => {
			const bins = `${path.dirname(process.execPath)}:${path.dirname(fzf ?? "")}`;
			await with_pick(empty, { PATH: bins }, async (pty) => {
				await pty.seen("q to close");
				await pty.write_state(with_item);
				await pty.seen("enter=open");
				await Bun.sleep(1000);
				pty.type(ESC);
				expect(await pty.exited).toBe(0);
			});
		},
		15_000,
	);
});
