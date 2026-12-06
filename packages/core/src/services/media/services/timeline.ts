import {
	accountId as to_account_id,
	accounts,
	DateGroupSchema,
	errors,
	profiles,
	userId as to_user_id,
} from "@devpad/schema/media";
import { err, ok, pipe, type Result } from "@f0rbit/corpus";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { requireAccountOwnership } from "../auth-ownership";
import type { AppContext } from "../context";
import type { ServiceError } from "../route-helpers";
import { type CorpusError, RawDataSchema, store } from "../storage";

const TimelineDataSchema = z.object({
	groups: z.array(DateGroupSchema),
});

const SnapshotMetaSchema = z
	.object({
		version: z.union([z.string(), z.number()]),
		created_at: z.union([z.string(), z.date()]),
	})
	.passthrough();

const TimelineSnapshotSchema = z.object({
	meta: SnapshotMetaSchema,
	data: TimelineDataSchema,
});

const RawSnapshotSchema = z.object({
	meta: SnapshotMetaSchema,
	data: RawDataSchema,
});

type TimelineSnapshot = z.infer<typeof TimelineSnapshotSchema>;
type RawSnapshot = z.infer<typeof RawSnapshotSchema>;

type TimelineGetError =
	| { kind: "store_error"; status: 500 }
	| { kind: "not_found"; status: 404 }
	| { kind: "parse_error"; status: 500 };

type RawRouteError = CorpusError | { kind: "parse_error"; message: string };

type TimelineOptions = {
	from?: string;
	to?: string;
};

type TimelineResult = {
	meta: { version: string | number; created_at: string | Date; github_usernames: string[] };
	data: { groups: z.infer<typeof DateGroupSchema>[] };
};

type RawDataResult = {
	meta: { version: string | number; created_at: string | Date };
	data: z.infer<typeof RawDataSchema>;
};

const get = async (
	ctx: AppContext,
	userId: string,
	options: TimelineOptions,
): Promise<Result<TimelineResult, ServiceError>> => {
	const { from, to } = options;

	const githubAccounts = await ctx.db
		.select({ platform_username: accounts.platform_username })
		.from(accounts)
		.innerJoin(profiles, eq(accounts.profile_id, profiles.id))
		.where(and(eq(profiles.user_id, userId), eq(accounts.platform, "github"), eq(accounts.is_active, true)));

	const githubUsernames = githubAccounts.map((a) => a.platform_username).filter((u): u is string => u !== null);

	const result = await pipe(store.timeline(ctx.backend, userId))
		.map_err((): TimelineGetError => ({ kind: "store_error", status: 500 }))
		.map(({ store: s }) => s)
		.flat_map(async (s): Promise<Result<TimelineSnapshot, TimelineGetError>> => {
			const latest = await s.get_latest();
			if (!latest.ok) {
				return latest.error.kind === "not_found"
					? err({ kind: "not_found" as const, status: 404 as const })
					: err({ kind: "store_error" as const, status: 500 as const });
			}
			return ok(latest.value as TimelineSnapshot);
		})
		.flat_map((raw): Result<TimelineSnapshot, TimelineGetError> => {
			const parsed = TimelineSnapshotSchema.safeParse(raw);
			return parsed.success ? ok(parsed.data) : err({ kind: "parse_error" as const, status: 500 as const });
		})
		.map((snapshot) => {
			const filteredGroups = snapshot.data.groups.filter((group) => {
				if (from && group.date < from) return false;
				if (to && group.date > to) return false;
				return true;
			});
			return {
				meta: { ...snapshot.meta, github_usernames: githubUsernames },
				data: { ...snapshot.data, groups: filteredGroups },
			};
		})
		.result();

	if (!result.ok) {
		const errorMap: Record<TimelineGetError["kind"], () => Result<never, ServiceError>> = {
			store_error: () => errors.storeError("get_timeline", "Failed to create timeline store"),
			not_found: () => errors.notFound("timeline"),
			parse_error: () => errors.parseError("Invalid timeline data format"),
		};
		return errorMap[result.error.kind]();
	}

	return ok(result.value);
};

// The account must belong to the caller AND be on the requested platform;
// anything else is indistinguishable from "no data" (existence never leaks).
const ownedAccountOnPlatform = async (
	ctx: AppContext,
	user_id: string,
	platform: string,
	account_id: string,
): Promise<boolean> => {
	const owned = await requireAccountOwnership(ctx.db, to_user_id(user_id), to_account_id(account_id));
	if (!owned.ok) return false;
	const row = await ctx.db
		.select({ platform: accounts.platform })
		.from(accounts)
		.where(eq(accounts.id, account_id))
		.get();
	return row?.platform === platform;
};

const getRaw = async (
	ctx: AppContext,
	user_id: string,
	platform: string,
	account_id: string,
): Promise<Result<RawDataResult, ServiceError>> => {
	if (!(await ownedAccountOnPlatform(ctx, user_id, platform, account_id))) {
		return errors.notFound("raw_data");
	}

	const result = await pipe(store.raw(ctx.backend, platform, account_id))
		.map_err((e): RawRouteError => e)
		.map(({ store: s }) => s)
		.flat_map(async (s): Promise<Result<unknown, RawRouteError>> => {
			const latest = await s.get_latest();
			if (!latest.ok) return err(latest.error);
			return ok(latest.value);
		})
		.flat_map((raw): Result<RawSnapshot, RawRouteError> => {
			const parsed = RawSnapshotSchema.safeParse(raw);
			return parsed.success ? ok(parsed.data) : err({ kind: "parse_error", message: parsed.error.message });
		})
		.map((snapshot) => ({ meta: snapshot.meta, data: snapshot.data }))
		.result();

	if (!result.ok) {
		const error = result.error;
		if (error.kind === "parse_error") {
			return errors.parseError("Invalid raw data format");
		}
		if (error.kind === "not_found") {
			return errors.notFound("raw_data");
		}
		return errors.storeError("get_raw", "Unexpected error");
	}

	return ok(result.value);
};

export const timelineService = {
	get,
	getRaw,
};

export type { TimelineOptions, TimelineResult, RawDataResult };
