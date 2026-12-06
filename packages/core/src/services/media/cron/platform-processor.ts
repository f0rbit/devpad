import type { Backend } from "@f0rbit/corpus";
import { pipe, type Result, to_nullable } from "@f0rbit/corpus";
import { createLogger } from "../../../utils/logger";
import { mergeByKey } from "../merge";
import type { ProviderError } from "../platforms/types";

const log = createLogger("cron:processor");

export type ProcessResult<TStats> = {
	account_id: string;
	meta_version: string;
	stats: TStats;
};

export type StoreStats = { version: string; newCount: number; total: number };
export const defaultStats: StoreStats = { version: "", newCount: 0, total: 0 };

export type MergeResult<T> = { merged: T; newCount: number };

type CreateStore<TData> = (
	backend: Backend,
	accountId: string,
) => Result<
	{
		store: {
			put: (data: TData) => Promise<Result<{ version: string }, unknown>>;
			get_latest: () => Promise<Result<{ data: TData }, unknown>>;
		};
		id: string;
	},
	unknown
>;

export type StoreConfig<TIncoming, TStored> = {
	name: string;
	create: CreateStore<TStored>;
	merge: (existing: TStored | null, incoming: TIncoming) => MergeResult<TStored>;
	getKey: (data: TIncoming) => string;
	getTotal: (merged: TStored) => number;
};

export type ProcessError = {
	kind: "fetch_failed" | "store_failed";
	message: string;
	original_kind?: string;
	retry_after_seconds?: number;
};

export type PlatformProvider<TFetch> = {
	fetch(token: string): Promise<Result<TFetch, ProviderError>>;
};

type StoreProcessor<TData> = {
	store: {
		put: (data: TData) => Promise<Result<{ version: string }, unknown>>;
		get_latest: () => Promise<Result<{ data: TData }, unknown>>;
	};
	id: string;
};

const loadExisting = async <T>(store: StoreProcessor<T>["store"]): Promise<T | null> =>
	to_nullable(await store.get_latest())?.data ?? null;

const processStore = async <TIncoming, TStored>(
	backend: Backend,
	accountId: string,
	config: StoreConfig<TIncoming, TStored>,
	incoming: TIncoming,
): Promise<StoreStats> => {
	const storeResult = config.create(backend, accountId);
	if (!storeResult.ok) {
		log.error(`Store creation failed for ${config.name}`, { accountId, error: storeResult.error });
		return defaultStats;
	}

	const store = storeResult.value.store;
	const existing = await loadExisting(store);
	const { merged, newCount } = config.merge(existing, incoming);

	log.debug(`Merging ${config.name}`, {
		accountId,
		hasExisting: existing !== null,
		mergedTotal: config.getTotal(merged),
		newCount,
	});

	const putResult = await store.put(merged);

	if (!putResult.ok) {
		log.error(`Store put failed for ${config.name}`, { accountId, error: putResult.error });
		return defaultStats;
	}

	return pipe(putResult)
		.map(({ version }) => ({ version, newCount, total: config.getTotal(merged) }))
		.tap(({ newCount: n, total }) => {
			log.debug(`Stored ${config.name}`, { new: n, total });
		})
		.unwrap_or(defaultStats);
};

export const storeWithMerge = async <TIncoming, TStored>(
	backend: Backend,
	accountId: string,
	config: StoreConfig<TIncoming, TStored>,
	incoming: TIncoming,
): Promise<StoreStats> => processStore(backend, accountId, config, incoming);

export const storeMeta = async <TMeta>(
	backend: Backend,
	accountId: string,
	create: CreateStore<TMeta>,
	meta: TMeta,
): Promise<string> => {
	const storeResult = create(backend, accountId);
	if (!storeResult.ok) return "";
	const putResult = await storeResult.value.store.put(meta);
	return putResult.ok ? putResult.value.version : "";
};

export const createMerger =
	<T>(getKey: (item: T) => string) =>
	<TStore extends { [K in string]: T[] }>(field: keyof TStore) =>
	(existing: TStore | null, incoming: TStore): MergeResult<T[]> =>
		mergeByKey(existing?.[field] as T[] | null, incoming[field] as T[], getKey);

// A real rate-limit response (429, or 403 with x-ratelimit-remaining: 0) is
// carried as retry_after_seconds so sync.ts records the reset time instead of
// counting a generic failure — quota exhaustion must not trip the circuit
// breaker (#163).
export const formatFetchError = (platform: string, error: ProviderError): ProcessError => ({
	kind: "fetch_failed",
	message: `${platform} fetch failed: ${error.kind}`,
	original_kind: error.kind,
	...(error.kind === "rate_limited" ? { retry_after_seconds: error.retry_after } : {}),
});
