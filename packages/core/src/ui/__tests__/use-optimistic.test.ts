import { describe, expect, test } from "bun:test";
import { err, ok, type Result } from "@f0rbit/corpus";
import { use_optimistic } from "../use-optimistic";

type Repo = { shown: boolean };

/** In-memory fake writer: every write parks until the test settles it. */
const create_fake_writer = () => {
	const calls: { key: string; next: Repo; settle: (result: Result<Repo, string>) => void }[] = [];
	const write = (key: string, next: Repo) =>
		new Promise<Result<Repo, string>>((resolve) => {
			calls.push({ key, next, settle: resolve });
		});
	return { calls, write };
};

const base: Record<string, Repo> = { "f0rbit/devpad": { shown: false }, "f0rbit/vault": { shown: true } };
const read = (key: string): Repo | undefined => base[key];
const toggle = (repo: Repo): Repo => ({ shown: !repo.shown });

describe("use_optimistic", () => {
	test("shows the optimistic value and is pending while the write is unresolved", async () => {
		const fake = create_fake_writer();
		const save = use_optimistic(read, fake.write);

		const done = save.run("f0rbit/devpad", toggle);
		expect(save.value("f0rbit/devpad")).toEqual({ shown: true });
		expect(save.pending("f0rbit/devpad")).toBe(true);
		expect(save.pending("f0rbit/vault")).toBe(false);
		expect(fake.calls[0]?.next).toEqual({ shown: true });

		fake.calls[0]?.settle(ok({ shown: true }));
		const result = await done;
		expect(result?.ok).toBe(true);
		expect(save.pending("f0rbit/devpad")).toBe(false);
		expect(save.value("f0rbit/devpad")).toEqual({ shown: true });
		expect(save.error("f0rbit/devpad")).toBeUndefined();
	});

	test("reverts and exposes the error when the writer returns err", async () => {
		const fake = create_fake_writer();
		const save = use_optimistic(read, fake.write);

		const done = save.run("f0rbit/vault", toggle);
		expect(save.value("f0rbit/vault")).toEqual({ shown: false });

		fake.calls[0]?.settle(err("rate limited"));
		await done;
		expect(save.value("f0rbit/vault")).toEqual({ shown: true });
		expect(save.pending("f0rbit/vault")).toBe(false);
		expect(save.error("f0rbit/vault")).toBe("rate limited");
		expect(save.error("f0rbit/devpad")).toBeUndefined();

		save.clear_error("f0rbit/vault");
		expect(save.error("f0rbit/vault")).toBeUndefined();
	});

	test("a retry clears the previous error; reverts land on the last settled value", async () => {
		const fake = create_fake_writer();
		const save = use_optimistic(read, fake.write);

		const first = save.run("f0rbit/devpad", toggle);
		fake.calls[0]?.settle(ok({ shown: true }));
		await first;

		const second = save.run("f0rbit/devpad", toggle);
		expect(save.value("f0rbit/devpad")).toEqual({ shown: false });
		fake.calls[1]?.settle(err("boom"));
		await second;
		expect(save.value("f0rbit/devpad")).toEqual({ shown: true });
		expect(save.error("f0rbit/devpad")).toBe("boom");

		const retry = save.run("f0rbit/devpad", toggle);
		expect(save.error("f0rbit/devpad")).toBeUndefined();
		fake.calls[2]?.settle(ok({ shown: false }));
		await retry;
		expect(save.value("f0rbit/devpad")).toEqual({ shown: false });
	});

	test("only the latest write settles a key", async () => {
		const fake = create_fake_writer();
		const save = use_optimistic(read, fake.write);

		const older = save.run("f0rbit/devpad", toggle);
		const newer = save.run("f0rbit/devpad", toggle);
		expect(save.value("f0rbit/devpad")).toEqual({ shown: false });

		fake.calls[1]?.settle(ok({ shown: false }));
		await newer;
		fake.calls[0]?.settle(err("stale"));
		await older;
		expect(save.value("f0rbit/devpad")).toEqual({ shown: false });
		expect(save.error("f0rbit/devpad")).toBeUndefined();
		expect(save.pending("f0rbit/devpad")).toBe(false);
	});

	test("sync hands the key back to read; an unknown key never writes", async () => {
		const fake = create_fake_writer();
		const save = use_optimistic(read, fake.write);
		const done = save.run("f0rbit/devpad", toggle);
		fake.calls[0]?.settle(ok({ shown: true }));
		await done;

		save.sync("f0rbit/devpad");
		expect(save.value("f0rbit/devpad")).toEqual({ shown: false });

		expect(await save.run("nope/nope", toggle)).toBeUndefined();
		expect(fake.calls.length).toBe(1);
	});
});
