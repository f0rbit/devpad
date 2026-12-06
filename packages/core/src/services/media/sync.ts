import type { AccountWithUser } from "@devpad/schema/media";
import {
	accounts,
	BlueskyRawSchema,
	type CommitGroup,
	type CronError,
	DevpadRawSchema,
	type Platform,
	profiles,
	rateLimits,
	type TimelineItem,
	YouTubeRawSchema,
} from "@devpad/schema/media";
import type { Backend, CorpusError, Store } from "@f0rbit/corpus";
import { err, ok, pipe, type Result, try_catch, try_catch_async } from "@f0rbit/corpus";
import { and, eq, sql } from "drizzle-orm";
import { createLogger } from "../../utils/logger";
import type { AppContext } from "./context";
import { processGitHubAccount } from "./cron/processors/github";
import { processRedditAccount } from "./cron/processors/reddit";
import { processTwitterAccount } from "./cron/processors/twitter";
import type { Database } from "./db";
import { GitHubProvider, normalizeBluesky, normalizeDevpad, normalizeYouTube } from "./platforms";
import { RedditProvider } from "./platforms/reddit";
import { TwitterProvider } from "./platforms/twitter";
import type { ProviderError } from "./platforms/types";
import { GITHUB_MIN_SYNC_INTERVAL_MINUTES, type RateLimitState, type RawData, shouldFetch, store } from "./storage";
import { timeline as tl } from "./timeline";
import { secrets, uuid } from "./utils";

// Re-export AccountWithUser for consumers
export type { AccountWithUser };

// ============================================================================
// Types
// ============================================================================

// `store_id`@`version` is a real corpus version (the meta store for multi-store
// platforms, the raw store otherwise) — it becomes the timeline's lineage parent.
export type RawSnapshot = {
	account_id: string;
	platform: string;
	store_id: string;
	version: string;
	data: unknown;
};

export type NormalizeError = {
	kind: "parse_error";
	platform: string;
	message: string;
};

export type PlatformGroups = {
	github: RawSnapshot[];
	reddit: RawSnapshot[];
	twitter: RawSnapshot[];
	other: RawSnapshot[];
};

export type PlatformProcessResult = {
	meta_version: string;
	stats: Record<string, unknown>;
	rate_limit?: SyncRateLimitSnapshot;
};

export type SyncRateLimitSnapshot = {
	remaining: number | null;
	limit_total: number | null;
	reset_at: string | null;
};

export type ProcessingError = {
	kind: string;
	message?: string;
	retry_after_seconds?: number;
};

export type CronProcessor = {
	shouldFetch: (account: AccountWithUser, lastFetchedAt: string | null) => boolean;
	createProvider: (ctx: AppContext) => unknown;
	processAccount: (
		backend: Backend,
		accountId: string,
		token: string,
		provider: unknown,
		account?: AccountWithUser,
	) => Promise<Result<PlatformProcessResult, ProcessingError>>;
};

type PlatformCapabilities = {
	fetchIntervalDays?: number;
	fetchIntervalMinutes?: number;
};

const PLATFORM_CAPABILITIES: Record<Platform, PlatformCapabilities> = {
	github: { fetchIntervalMinutes: GITHUB_MIN_SYNC_INTERVAL_MINUTES },
	reddit: {},
	twitter: { fetchIntervalDays: 3 },
	bluesky: {},
	youtube: {},
	devpad: {},
};

const MULTI_STORE_PLATFORMS: Platform[] = ["github", "reddit", "twitter"];

const getPlatformCapabilities = (platform: Platform): PlatformCapabilities => PLATFORM_CAPABILITIES[platform];

// ============================================================================
// Account Processor
// ============================================================================

const logAccount = createLogger("sync:account");

type RateLimitRow = {
	remaining: number | null;
	limit_total: number | null;
	reset_at: string | null;
	consecutive_failures: number | null;
	circuit_open_until: string | null;
};

const parseDate = (iso: string | null): Date | null => (iso ? new Date(iso) : null);

const toMilliseconds = (capabilities: PlatformCapabilities): number | null => {
	if (capabilities.fetchIntervalDays !== undefined) return capabilities.fetchIntervalDays * 24 * 60 * 60 * 1000;
	if (capabilities.fetchIntervalMinutes !== undefined) return capabilities.fetchIntervalMinutes * 60 * 1000;
	return null;
};

export const shouldFetchForPlatform = (platform: Platform, lastFetchedAt: string | null): boolean => {
	const intervalMs = toMilliseconds(getPlatformCapabilities(platform));
	if (intervalMs === null) return true;
	if (!lastFetchedAt) return true;
	const lastFetch = new Date(lastFetchedAt);
	const now = new Date();
	return now.getTime() - lastFetch.getTime() >= intervalMs;
};

const toRateLimitState = (row: RateLimitRow | null): RateLimitState => ({
	remaining: row?.remaining ?? null,
	limit_total: row?.limit_total ?? null,
	reset_at: parseDate(row?.reset_at ?? null),
	consecutive_failures: row?.consecutive_failures ?? 0,
	last_failure_at: null,
	circuit_open_until: parseDate(row?.circuit_open_until ?? null),
});

const formatProviderError = (e: ProviderError): string => {
	switch (e.kind) {
		case "api_error":
			return `API error ${String(e.status)}: ${String(e.message)}`;
		case "bad_request":
			return `Bad request: ${String(e.message)}`;
		case "network_error":
			return e.cause?.message ?? "Network error";
		case "rate_limited":
			return `Rate limited, retry after ${String(e.retry_after)}s`;
		case "auth_expired":
			return `Auth expired: ${String(e.message)}`;
		case "parse_error":
			return `Parse error: ${String(e.message)}`;
	}
};

const formatCorpusError = (e: CorpusError): string => {
	switch (e.kind) {
		case "not_found":
		case "already_exists":
		case "concurrent_modification":
			return `${e.kind}: ${e.store_id}@${e.version}`;
		case "storage_error":
			return `storage_error (${e.operation}): ${e.cause.message}`;
		case "decode_error":
		case "encode_error":
			return `${e.kind}: ${e.cause.message}`;
		case "hash_mismatch":
			return `hash_mismatch: expected ${e.expected}, got ${e.actual}`;
		case "invalid_config":
			return `invalid_config: ${e.message}`;
		case "validation_error":
			return `validation_error: ${e.message}`;
		case "observation_not_found":
			return `observation_not_found: ${e.id}`;
		case "transaction_aborted":
			return `transaction_aborted (${e.reason})${e.cause ? `: ${e.cause.message}` : ""}`;
		case "partial_commit":
			return `partial_commit: ${String(e.ops_completed)} completed, ${String(e.ops_failed)} failed`;
	}
};

export const recordFailure = async (db: Database, accountId: string): Promise<void> => {
	const now = new Date().toISOString();
	await db
		.insert(rateLimits)
		.values({
			id: uuid(),
			account_id: accountId,
			consecutive_failures: 1,
			last_failure_at: now,
			updated_at: now,
		})
		.onConflictDoUpdate({
			target: rateLimits.account_id,
			set: {
				consecutive_failures: sql`${rateLimits.consecutive_failures} + 1`,
				last_failure_at: now,
				updated_at: now,
			},
		});
};

// A real rate-limit response (429 / 403 with remaining 0): record remaining=0
// and the reset time so shouldFetch blocks until reset — WITHOUT incrementing
// consecutive_failures, since shared-quota exhaustion isn't the account's fault
// and must not open the circuit breaker (#163).
export const recordRateLimited = async (db: Database, accountId: string, retryAfterSeconds: number): Promise<void> => {
	const now = new Date().toISOString();
	const reset_at = new Date(Date.now() + retryAfterSeconds * 1000).toISOString();
	await db
		.insert(rateLimits)
		.values({
			id: uuid(),
			account_id: accountId,
			remaining: 0,
			reset_at,
			last_failure_at: now,
			updated_at: now,
		})
		.onConflictDoUpdate({
			target: rateLimits.account_id,
			set: {
				remaining: 0,
				reset_at,
				last_failure_at: now,
				updated_at: now,
			},
		});
};

type SuccessRateLimit = {
	remaining: number | null;
	limit_total: number | null;
	reset_at: string | null;
};

export const recordSuccess = async (db: Database, accountId: string, rate_limit?: SuccessRateLimit): Promise<void> => {
	const now = new Date().toISOString();
	const base_set = {
		consecutive_failures: 0,
		updated_at: now,
	};
	const rate_limit_set = rate_limit
		? {
				remaining: rate_limit.remaining,
				limit_total: rate_limit.limit_total,
				reset_at: rate_limit.reset_at,
			}
		: {};

	await db
		.insert(rateLimits)
		.values({
			id: uuid(),
			account_id: accountId,
			consecutive_failures: 0,
			remaining: rate_limit?.remaining ?? null,
			limit_total: rate_limit?.limit_total ?? null,
			reset_at: rate_limit?.reset_at ?? null,
			updated_at: now,
		})
		.onConflictDoUpdate({
			target: rateLimits.account_id,
			set: { ...base_set, ...rate_limit_set },
		});
	await db.update(accounts).set({ last_fetched_at: now, updated_at: now }).where(eq(accounts.id, accountId));
};

const logProcessError =
	(accountId: string): ((e: CronError) => void) =>
	(e: CronError): void => {
		switch (e.kind) {
			case "encryption_error":
				logAccount.error("Encryption error", { account_id: accountId, operation: e.operation, message: e.message });
				break;
			case "network_error":
				logAccount.error("Network error", { account_id: accountId, message: e.message });
				break;
			case "store_error":
				logAccount.error("Store error", { account_id: accountId, operation: e.operation, message: e.message });
				break;
			case "auth_expired":
				logAccount.error("Auth expired", { account_id: accountId, message: e.message });
				break;
		}
	};

const toProcessError = (e: ProviderError): CronError => ({
	kind: "network_error",
	message: formatProviderError(e),
});

const metaStoreIdFor = (platform: Platform, account_id: string): string => {
	switch (platform) {
		case "github":
			return store.id.github.meta(account_id);
		case "reddit":
			return store.id.reddit.meta(account_id);
		case "twitter":
			return store.id.twitter.meta(account_id);
		case "bluesky":
		case "youtube":
		case "devpad":
			return store.id.raw(platform, account_id);
	}
};

const processPlatformAccountWithProcessor = async (
	ctx: AppContext,
	account: AccountWithUser,
	processor: CronProcessor,
	platform: Platform,
): Promise<Result<AccountSyncOutcome, ProcessingError>> =>
	pipe(secrets.decrypt(account.access_token_encrypted, ctx.encryptionKey))
		.map_err((e): ProcessingError => ({ kind: e.kind, message: e.message }))
		.tap_err(() => {
			logAccount.error("Decryption failed", { platform, account_id: account.id });
		})
		.flat_map(async (token): Promise<Result<PlatformProcessResult, ProcessingError>> => {
			const provider = processor.createProvider(ctx);
			return processor.processAccount(ctx.backend, account.id, token, provider, account);
		})
		.tap_err(async (e) => {
			logAccount.error("Processing failed", { platform, account_id: account.id, error: e });
			if (e.retry_after_seconds !== undefined) {
				await recordRateLimited(ctx.db, account.id, e.retry_after_seconds);
			} else {
				await recordFailure(ctx.db, account.id);
			}
		})
		.tap((result) => recordSuccess(ctx.db, account.id, result.rate_limit))
		.map(
			(result): AccountSyncOutcome => ({
				status: "synced",
				snapshot: {
					account_id: account.id,
					platform,
					store_id: metaStoreIdFor(platform, account.id),
					version: result.meta_version,
					data: {
						type: `${platform}_multi_store`,
						...result.stats,
					},
				},
			}),
		)
		.result();

const processGenericAccount = async (
	ctx: AppContext,
	account: AccountWithUser,
): Promise<Result<AccountSyncOutcome, ProcessingError>> =>
	pipe(secrets.decrypt(account.access_token_encrypted, ctx.encryptionKey))
		.map_err((e): CronError => ({ kind: "encryption_error", operation: "decrypt", message: e.message }))
		.flat_map((token) => {
			const result = ctx.providerFactory.create(account.platform, account.platform_user_id, token);
			return pipe(result)
				.map_err((e) => toProcessError(e))
				.tap_err(() => recordFailure(ctx.db, account.id))
				.result();
		})
		.flat_map((raw_data) =>
			pipe(store.raw(ctx.backend, account.platform, account.id))
				.map_err((e): CronError => ({ kind: "store_error", operation: "create", message: formatCorpusError(e) }))
				.map(({ store: s }) => ({ raw_data, store: s }))
				.result(),
		)
		.flat_map(({ raw_data, store: accountStore }) =>
			pipe(accountStore.put(raw_data as RawData, { tags: [`platform:${account.platform}`, `account:${account.id}`] }))
				.map_err((e): CronError => ({ kind: "store_error", operation: "put", message: formatCorpusError(e) }))
				.map((result: { version: string }) => ({ raw_data, version: result.version }))
				.result(),
		)
		.tap_err(logProcessError(account.id))
		.tap(() => recordSuccess(ctx.db, account.id))
		.map_err((e): ProcessingError => ({ kind: e.kind, message: e.message }))
		.map(
			(result: { raw_data: Record<string, unknown>; version: string }): AccountSyncOutcome => ({
				status: "synced",
				snapshot: {
					account_id: account.id,
					platform: account.platform,
					store_id: store.id.raw(account.platform, account.id),
					version: result.version,
					data: result.raw_data,
				},
			}),
		)
		.result();

export type ProcessAccountOptions = {
	// Bypasses the platform fetch interval (manual single-account refresh).
	// The quota-reserve / rate-limit gates always stay active.
	force?: boolean;
};

// "skipped" is a deliberate no-op (rate-limit/circuit gate or fetch interval),
// never a failure; callers count synced/skipped/failed from this alone.
export type AccountSyncOutcome =
	| { status: "synced"; snapshot: RawSnapshot }
	| { status: "skipped"; reason: "rate_limited" | "interval" };

const skipped = (reason: "rate_limited" | "interval"): Result<AccountSyncOutcome, ProcessingError> =>
	ok({ status: "skipped", reason });

export const processAccount = async (
	ctx: AppContext,
	account: AccountWithUser,
	options: ProcessAccountOptions = {},
): Promise<Result<AccountSyncOutcome, ProcessingError>> => {
	const rateLimitRow = await ctx.db
		.select({
			remaining: rateLimits.remaining,
			limit_total: rateLimits.limit_total,
			reset_at: rateLimits.reset_at,
			consecutive_failures: rateLimits.consecutive_failures,
			circuit_open_until: rateLimits.circuit_open_until,
		})
		.from(rateLimits)
		.where(eq(rateLimits.account_id, account.id))
		.get();

	if (!shouldFetch(toRateLimitState(rateLimitRow ?? null))) {
		return skipped("rate_limited");
	}

	const platform = account.platform as Platform;

	switch (platform) {
		case "github": {
			if (!options.force && !shouldFetchForPlatform("github", account.last_fetched_at ?? null)) {
				return skipped("interval");
			}
			const provider = ctx.gitHubProvider ?? new GitHubProvider();
			const processor: CronProcessor = {
				shouldFetch: () => true,
				createProvider: () => provider,
				processAccount: processGitHubAccount as CronProcessor["processAccount"],
			};
			return processPlatformAccountWithProcessor(ctx, account, processor, platform);
		}
		case "reddit": {
			const provider = new RedditProvider();
			const processor: CronProcessor = {
				shouldFetch: () => true,
				createProvider: () => provider,
				processAccount: (backend, accountId, token, p, acc) =>
					processRedditAccount(backend, accountId, token, p as RedditProvider, acc),
			};
			return processPlatformAccountWithProcessor(ctx, account, processor, platform);
		}
		case "twitter": {
			if (!options.force && !shouldFetchForPlatform("twitter", account.last_fetched_at ?? null)) {
				return skipped("interval");
			}
			const provider = ctx.twitterProvider ?? new TwitterProvider();
			const processor: CronProcessor = {
				shouldFetch: () => true,
				createProvider: () => provider,
				processAccount: processTwitterAccount as CronProcessor["processAccount"],
			};
			return processPlatformAccountWithProcessor(ctx, account, processor, platform);
		}
		case "bluesky":
		case "youtube":
		case "devpad":
			return processGenericAccount(ctx, account);
	}
};

// ============================================================================
// Timeline Builder
// ============================================================================

const logTimeline = createLogger("sync:timeline");

type TimelineEntry = TimelineItem | CommitGroup;

const isMultiStore = (platform: string): boolean => MULTI_STORE_PLATFORMS.includes(platform as Platform);

export const groupSnapshotsByPlatform = (snapshots: RawSnapshot[]): PlatformGroups => ({
	github: snapshots.filter((s) => s.platform === "github"),
	reddit: snapshots.filter((s) => s.platform === "reddit"),
	twitter: snapshots.filter((s) => s.platform === "twitter"),
	other: snapshots.filter((s) => !isMultiStore(s.platform)),
});

export const loadPlatformItems = async <T>(
	backend: Backend,
	snapshots: RawSnapshot[],
	loader: (backend: Backend, accountId: string) => Promise<T>,
	normalizer: (data: T) => TimelineItem[],
): Promise<TimelineItem[]> => {
	const items: TimelineItem[] = [];
	for (const snapshot of snapshots) {
		const data = await loader(backend, snapshot.account_id);
		items.push(...normalizer(data));
	}
	return items;
};

const normalizeSnapshot = (snapshot: RawSnapshot): Result<TimelineItem[], NormalizeError> =>
	try_catch(
		() => {
			const platform = snapshot.platform as Platform;
			switch (platform) {
				case "github":
				case "reddit":
				case "twitter":
					return [];
				case "bluesky": {
					const blueskyParsed = BlueskyRawSchema.parse(snapshot.data);
					return normalizeBluesky(blueskyParsed);
				}
				case "youtube": {
					const youtubeParsed = YouTubeRawSchema.parse(snapshot.data);
					return normalizeYouTube(youtubeParsed);
				}
				case "devpad": {
					const devpadParsed = DevpadRawSchema.parse(snapshot.data);
					return normalizeDevpad(devpadParsed);
				}
				default: {
					const _: never = platform;
					logTimeline.warn("Unknown platform in normalizeSnapshot", { platform: snapshot.platform });
					return [];
				}
			}
		},
		(e): NormalizeError => ({ kind: "parse_error", platform: snapshot.platform, message: String(e) }),
	);

export const normalizeOtherSnapshots = (snapshots: RawSnapshot[]): TimelineItem[] => {
	const results = snapshots.map((snapshot) => normalizeSnapshot(snapshot));

	for (const r of results) {
		if (!r.ok) {
			logTimeline.error("Normalization failed", { platform: r.error.platform, message: r.error.message });
		}
	}

	return results.filter((r): r is { ok: true; value: TimelineItem[] } => r.ok).flatMap((r) => r.value);
};

export const generateTimeline = (userId: string, items: TimelineItem[]) => {
	logTimeline.debug("Generating timeline", { user_id: userId, item_count: items.length });

	const entries: TimelineEntry[] = tl.group(items);
	const dateGroups = tl.byDate(entries);

	logTimeline.debug("Timeline generated", { user_id: userId, entries: entries.length, date_groups: dateGroups.length });

	return {
		user_id: userId,
		generated_at: new Date().toISOString(),
		groups: dateGroups,
	};
};

// ============================================================================
// User timeline regeneration
// ============================================================================

export type TimelineRegenError =
	| { kind: "store_error"; operation: string; account_id?: string; message: string }
	| { kind: "db_error"; message: string };

export type TimelineRegenResult = {
	version: string;
	snapshot_count: number;
	item_count: number;
};

type RegenContext = { db: Database; backend: Backend };

type RegenAccount = { id: string; platform: string };

const regenStoreFailure = (
	operation: string,
	error: CorpusError,
	account_id?: string,
): Result<never, TimelineRegenError> => {
	const message = formatCorpusError(error);
	logTimeline.error("Timeline regeneration store failure", { operation, account_id, message });
	return err({ kind: "store_error", operation, account_id, message });
};

// not_found = the account has nothing stored yet (skip it). Any other read
// failure aborts the whole regen: writing a timeline without that account's
// items would silently drop them until the next successful sync.
const latestSnapshot = async <T>(
	account: RegenAccount,
	store_result: Result<{ store: Store<T>; id: string }, CorpusError>,
	to_data: (data: T) => unknown,
): Promise<Result<RawSnapshot | null, TimelineRegenError>> => {
	if (!store_result.ok) return regenStoreFailure("snapshot_store", store_result.error, account.id);
	const latest = await store_result.value.store.get_latest();
	if (!latest.ok) {
		if (latest.error.kind === "not_found") return ok(null);
		return regenStoreFailure("snapshot_read", latest.error, account.id);
	}
	return ok({
		account_id: account.id,
		platform: account.platform,
		store_id: store_result.value.id,
		version: latest.value.meta.version,
		data: to_data(latest.value.data),
	});
};

const snapshotForAccount = (
	backend: Backend,
	account: RegenAccount,
): Promise<Result<RawSnapshot | null, TimelineRegenError>> => {
	if (account.platform === "github")
		return latestSnapshot(account, store.github.meta(backend, account.id), () => ({ type: "github_multi_store" }));
	if (account.platform === "reddit")
		return latestSnapshot(account, store.reddit.meta(backend, account.id), () => ({ type: "reddit_multi_store" }));
	if (account.platform === "twitter")
		return latestSnapshot(account, store.twitter.meta(backend, account.id), () => ({ type: "twitter_multi_store" }));
	return latestSnapshot(account, store.raw(backend, account.platform, account.id), (data) => data);
};

const activeAccountsForUser = (db: Database, user_id: string): Promise<Result<RegenAccount[], TimelineRegenError>> =>
	try_catch_async(
		() =>
			db
				.select({ id: accounts.id, platform: accounts.platform })
				.from(accounts)
				.innerJoin(profiles, eq(accounts.profile_id, profiles.id))
				.where(and(eq(profiles.user_id, user_id), eq(accounts.is_active, true))),
		(e): TimelineRegenError => {
			logTimeline.error("Timeline regeneration account query failed", { user_id, error: String(e) });
			return { kind: "db_error", message: String(e) };
		},
	);

export const gatherLatestSnapshots = async (
	backend: Backend,
	accountList: RegenAccount[],
): Promise<Result<RawSnapshot[], TimelineRegenError>> => {
	const results = await Promise.all(accountList.map((account) => snapshotForAccount(backend, account)));
	const snapshots: RawSnapshot[] = [];
	for (const r of results) {
		if (!r.ok) return r;
		if (r.value) snapshots.push(r.value);
	}
	return ok(snapshots);
};

const loadTimelineItems = async (backend: Backend, snapshots: RawSnapshot[]): Promise<TimelineItem[]> => {
	const byPlatform = groupSnapshotsByPlatform(snapshots);
	const [githubItems, redditItems, twitterItems] = await Promise.all([
		loadPlatformItems(backend, byPlatform.github, (b, id) => tl.loaders.github(b, id), tl.normalizers.github),
		loadPlatformItems(backend, byPlatform.reddit, tl.loaders.reddit, (data) => tl.normalizers.reddit(data, "")),
		loadPlatformItems(backend, byPlatform.twitter, tl.loaders.twitter, tl.normalizers.twitter),
	]);
	const otherItems = normalizeOtherSnapshots(byPlatform.other);
	return [...githubItems, ...redditItems, ...twitterItems, ...otherItems];
};

// Always a FULL recompute from the latest stores of every active account the
// user owns — never from a caller-supplied subset. Two concurrent regens then
// both write a complete timeline, so last-writer-wins is benign.
export const regenerateUserTimeline = async (
	ctx: RegenContext,
	user_id: string,
): Promise<Result<TimelineRegenResult, TimelineRegenError>> => {
	const account_list = await activeAccountsForUser(ctx.db, user_id);
	if (!account_list.ok) return account_list;

	const snapshots = await gatherLatestSnapshots(ctx.backend, account_list.value);
	if (!snapshots.ok) {
		logTimeline.warn("Timeline regeneration aborted; previous timeline kept", { user_id, error: snapshots.error });
		return snapshots;
	}

	const items = await loadTimelineItems(ctx.backend, snapshots.value);
	const generated = generateTimeline(user_id, items);
	const parents = snapshots.value.map((s) => ({ store_id: s.store_id, version: s.version, role: "source" as const }));

	const timeline_store = store.timeline(ctx.backend, user_id);
	if (!timeline_store.ok) return regenStoreFailure("timeline_store", timeline_store.error);
	const put = await timeline_store.value.store.put(generated, { parents });
	if (!put.ok) return regenStoreFailure("timeline_put", put.error);

	logTimeline.info("Timeline stored", {
		user_id,
		accounts: account_list.value.length,
		snapshots: snapshots.value.length,
		items: items.length,
		date_groups: generated.groups.length,
	});

	return ok({ version: put.value.version, snapshot_count: snapshots.value.length, item_count: items.length });
};

export type RegenerateManyResult = { generated: string[]; failed: string[] };

export const regenerateTimelinesForUsers = async (
	ctx: RegenContext,
	user_ids: Iterable<string>,
): Promise<RegenerateManyResult> => {
	const outcome: RegenerateManyResult = { generated: [], failed: [] };
	for (const user_id of user_ids) {
		const result = await regenerateUserTimeline(ctx, user_id);
		if (result.ok) outcome.generated.push(user_id);
		else outcome.failed.push(user_id);
	}
	return outcome;
};

export const userTimeline = {
	generate: generateTimeline,
	gather: gatherLatestSnapshots,
	regenerate: regenerateUserTimeline,
	regenerateMany: regenerateTimelinesForUsers,
	snapshots: {
		group: groupSnapshotsByPlatform,
		normalize: normalizeOtherSnapshots,
	},
	platform: {
		load: loadPlatformItems,
	},
};
