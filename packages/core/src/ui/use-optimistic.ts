/**
 * @module ui/use-optimistic
 *
 * Optimistic per-key writes (house pattern 5, generalised from media's
 * `git-hub-settings.tsx` repo rows). `run(key, update)` shows `update(current)`
 * immediately, marks the key pending, and awaits the injected writer:
 *   - `ok(value)`  → the written value becomes the settled value for the key
 *                    (until `sync(key)` hands control back to `read`);
 *   - `err(error)` → the optimistic value is dropped (revert) and `error(key)` exposes it.
 * Only the LATEST run per key settles it; an older in-flight write that resolves
 * after a newer one is ignored, so rapid toggles can't flicker back.
 *
 * Signals only (no memos/effects), so it behaves identically under the SSR
 * build `bun test` resolves and in the browser.
 */
import type { Result } from "@f0rbit/corpus";
import { createSignal } from "solid-js";

export type OptimisticWriter<K, T, E> = (key: K, next: T) => Promise<Result<T, E>>;

export type Optimistic<K, T, E> = {
	/** Optimistic ?? settled ?? read(key). */
	value: (key: K) => T | undefined;
	pending: (key: K) => boolean;
	error: (key: K) => E | undefined;
	/** Apply `update` to the current value and write it. Resolves with the writer's Result (or `undefined` if the key has no value). */
	run: (key: K, update: (current: T) => T) => Promise<Result<T, E> | undefined>;
	/** Forget settled values and errors (one key, or all) so `read` is the source again — call after a reload. */
	sync: (key?: K) => void;
	clear_error: (key: K) => void;
};

const without = <K, V>(map: ReadonlyMap<K, V>, key: K): Map<K, V> => {
	const next = new Map(map);
	next.delete(key);
	return next;
};

const with_entry = <K, V>(map: ReadonlyMap<K, V>, key: K, value: V): Map<K, V> => new Map(map).set(key, value);

export function use_optimistic<K, T, E>(
	read: (key: K) => T | undefined,
	write: OptimisticWriter<K, T, E>,
): Optimistic<K, T, E> {
	const [optimistic, set_optimistic] = createSignal<ReadonlyMap<K, T>>(new Map());
	const [settled, set_settled] = createSignal<ReadonlyMap<K, T>>(new Map());
	const [errors, set_errors] = createSignal<ReadonlyMap<K, E>>(new Map());
	const [inflight, set_inflight] = createSignal<ReadonlyMap<K, number>>(new Map());
	let sequence = 0;

	const value = (key: K): T | undefined => {
		const pending_value = optimistic().get(key);
		if (pending_value !== undefined) return pending_value;
		const settled_value = settled().get(key);
		return settled_value ?? read(key);
	};

	const run = async (key: K, update: (current: T) => T): Promise<Result<T, E> | undefined> => {
		const current = value(key);
		if (current === undefined) return undefined;
		const next = update(current);
		sequence += 1;
		const ticket = sequence;
		set_optimistic((map) => with_entry(map, key, next));
		set_errors((map) => without(map, key));
		set_inflight((map) => with_entry(map, key, ticket));

		const result = await write(key, next);
		if (inflight().get(key) !== ticket) return result;

		set_inflight((map) => without(map, key));
		set_optimistic((map) => without(map, key));
		if (result.ok) {
			set_settled((map) => with_entry(map, key, result.value));
			return result;
		}
		set_errors((map) => with_entry(map, key, result.error));
		return result;
	};

	const sync = (key?: K) => {
		if (key === undefined) {
			set_settled(new Map());
			set_errors(new Map());
			return;
		}
		set_settled((map) => without(map, key));
		set_errors((map) => without(map, key));
	};

	return {
		value,
		pending: (key) => inflight().has(key),
		error: (key) => errors().get(key),
		run,
		sync,
		clear_error: (key) => {
			set_errors((map) => without(map, key));
		},
	};
}
