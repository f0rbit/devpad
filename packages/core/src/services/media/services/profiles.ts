import {
	accountId,
	accounts,
	errors,
	type FilterItemType,
	type NewProfileFilter,
	type ProfileId,
	type ProfileRepoVisibility,
	type ProfileStats,
	type ProfileVisibility,
	profileFilters,
	profiles,
	type SetRepoVisibilityInput,
	type TimelineDate,
	type UserId,
} from "@devpad/schema/media";
import { ok, type Result } from "@f0rbit/corpus";
import { and, eq } from "drizzle-orm";
import { requireAccountOwnership, requireProfileOwnership } from "../auth-ownership";
import type { AppContext } from "../context";
import type { Database } from "../db";
import type { ServiceError } from "../route-helpers";
import {
	generateProfileStats,
	generateProfileTimeline,
	type GitHubRepoSummary,
	loadGitHubRepoSummaries,
	type ProfileTimelineError,
	type ProfileTimelineResult,
} from "../timeline";
import { include_rows_for, type RepoRule, repo_visibility, same_repo } from "../timeline/visibility";
import { uuid } from "../utils";

type ProfileWithRelations = {
	id: string;
	slug: string;
	name: string;
	description: string | null;
	theme: string | null;
	created_at: string;
	updated_at: string;
	filters: Array<{
		id: string;
		account_id: string;
		filter_type: "include" | "exclude";
		filter_key: string;
		filter_value: string;
		item_type: FilterItemType | null;
	}>;
};

type CreateProfileInput = {
	slug: string;
	name: string;
	description?: string | null;
	theme?: string | null;
};

type UpdateProfileInput = Partial<CreateProfileInput>;

type AddFilterInput = {
	account_id: string;
	filter_type: "include" | "exclude";
	filter_key: string;
	filter_value: string;
	item_type?: FilterItemType;
};

type FilterWithPlatform = {
	id: string;
	account_id: string;
	platform: string | null;
	filter_type: "include" | "exclude";
	filter_key: string;
	filter_value: string;
	item_type: FilterItemType | null;
	created_at: string;
};

const checkSlugUniqueness = async (
	db: Database,
	uid: string,
	slug: string,
	excludeProfileId?: string,
): Promise<boolean> => {
	const existing = await db
		.select({ id: profiles.id })
		.from(profiles)
		.where(and(eq(profiles.user_id, uid), eq(profiles.slug, slug)))
		.get();

	if (!existing) return true;
	if (excludeProfileId && existing.id === excludeProfileId) return true;
	return false;
};

const loadProfileWithRelations = async (
	db: Database,
	profId: string,
	uid: string,
): Promise<ProfileWithRelations | null> => {
	const profile = await db.select().from(profiles).where(eq(profiles.id, profId)).get();
	if (!profile || profile.user_id !== uid) return null;

	const filterRows = await db.select().from(profileFilters).where(eq(profileFilters.profile_id, profId));

	const filters = filterRows.map((f) => ({
		id: f.id,
		account_id: f.account_id,
		filter_type: f.filter_type,
		filter_key: f.filter_key,
		filter_value: f.filter_value,
		item_type: f.item_type,
	}));

	return {
		id: profile.id,
		slug: profile.slug,
		name: profile.name,
		description: profile.description,
		theme: profile.theme,
		created_at: profile.created_at,
		updated_at: profile.updated_at,
		filters,
	};
};

type ProfileListItem = {
	id: string;
	slug: string;
	name: string;
	description: string | null;
	theme: string | null;
	created_at: string;
	updated_at: string;
};

const list = async (ctx: AppContext, uid: UserId): Promise<Result<{ profiles: ProfileListItem[] }, ServiceError>> => {
	const userProfiles = await ctx.db
		.select({
			id: profiles.id,
			slug: profiles.slug,
			name: profiles.name,
			description: profiles.description,
			theme: profiles.theme,
			created_at: profiles.created_at,
			updated_at: profiles.updated_at,
		})
		.from(profiles)
		.where(eq(profiles.user_id, uid));

	return ok({ profiles: userProfiles });
};

const create = async (
	ctx: AppContext,
	uid: UserId,
	input: CreateProfileInput,
): Promise<Result<{ profile: ProfileWithRelations | null }, ServiceError>> => {
	const isUnique = await checkSlugUniqueness(ctx.db, uid, input.slug);
	if (!isUnique) {
		return errors.conflict("profile", "A profile with this slug already exists");
	}

	const now = new Date().toISOString();
	const newProfileId = uuid();

	await ctx.db.insert(profiles).values({
		id: newProfileId,
		user_id: uid,
		slug: input.slug,
		name: input.name,
		description: input.description ?? null,
		theme: input.theme ?? null,
		created_at: now,
		updated_at: now,
	});

	const created = await loadProfileWithRelations(ctx.db, newProfileId, uid);
	return ok({ profile: created });
};

const get = async (
	ctx: AppContext,
	uid: UserId,
	profId: ProfileId,
): Promise<Result<{ profile: ProfileWithRelations | null }, ServiceError>> => {
	const ownershipResult = await requireProfileOwnership(ctx.db, uid, profId);
	if (!ownershipResult.ok) return ownershipResult;

	const profileData = await loadProfileWithRelations(ctx.db, profId, uid);
	if (!profileData) {
		return errors.notFound("profile");
	}

	return ok({ profile: profileData });
};

const update = async (
	ctx: AppContext,
	uid: UserId,
	profId: ProfileId,
	updates: UpdateProfileInput,
): Promise<Result<{ profile: ProfileWithRelations | null }, ServiceError>> => {
	const ownershipResult = await requireProfileOwnership(ctx.db, uid, profId);
	if (!ownershipResult.ok) return ownershipResult;

	if (Object.keys(updates).length === 0) {
		return errors.badRequest("No fields to update");
	}

	if (updates.slug) {
		const isUnique = await checkSlugUniqueness(ctx.db, uid, updates.slug, profId);
		if (!isUnique) {
			return errors.conflict("profile", "A profile with this slug already exists");
		}
	}

	const now = new Date().toISOString();

	await ctx.db
		.update(profiles)
		.set({
			...updates,
			updated_at: now,
		})
		.where(eq(profiles.id, profId));

	const updated = await loadProfileWithRelations(ctx.db, profId, uid);
	return ok({ profile: updated });
};

const remove = async (
	ctx: AppContext,
	uid: UserId,
	profId: ProfileId,
): Promise<Result<{ deleted: boolean; id: string }, ServiceError>> => {
	const ownershipResult = await requireProfileOwnership(ctx.db, uid, profId);
	if (!ownershipResult.ok) return ownershipResult;

	await ctx.db.delete(profiles).where(eq(profiles.id, profId));

	return ok({ deleted: true, id: profId });
};

type TimelineQueryOptions = {
	limit?: number;
	/** Exclusive YYYY-MM-DD upper bound. */
	before?: TimelineDate;
	/** Inclusive YYYY-MM-DD lower bound. */
	since?: TimelineDate;
};

/** The caller's own profile by slug — another user's slug reads as not found. */
const owned_profile_id = async (ctx: AppContext, uid: UserId, slug: string): Promise<string | null> => {
	const row = await ctx.db
		.select({ id: profiles.id })
		.from(profiles)
		.where(and(eq(profiles.slug, slug), eq(profiles.user_id, uid)))
		.get();
	return row?.id ?? null;
};

const as_service_result = <T>(result: Result<T, ProfileTimelineError>): Result<T, ServiceError> => {
	if (result.ok) return ok(result.value);
	if (result.error.kind === "not_found") return errors.notFound("profile");
	return errors.storeError("timeline_generation", result.error.message);
};

const timeline = async (
	ctx: AppContext,
	uid: UserId,
	slug: string,
	options: TimelineQueryOptions,
): Promise<Result<ProfileTimelineResult, ServiceError>> => {
	const { limit = 100, before, since } = options;

	const profile_id = await owned_profile_id(ctx, uid, slug);
	if (!profile_id) return errors.notFound("profile");

	return as_service_result(
		await generateProfileTimeline({ db: ctx.db, backend: ctx.backend, profileId: profile_id, limit, before, since }),
	);
};

const stats = async (ctx: AppContext, uid: UserId, slug: string): Promise<Result<ProfileStats, ServiceError>> => {
	const profile_id = await owned_profile_id(ctx, uid, slug);
	if (!profile_id) return errors.notFound("profile");

	return as_service_result(await generateProfileStats({ db: ctx.db, backend: ctx.backend, profileId: profile_id }));
};

const filtersList = async (
	ctx: AppContext,
	uid: UserId,
	profId: ProfileId,
): Promise<Result<{ filters: FilterWithPlatform[] }, ServiceError>> => {
	const ownershipResult = await requireProfileOwnership(ctx.db, uid, profId);
	if (!ownershipResult.ok) return ownershipResult;

	const filterRows = await ctx.db
		.select({
			id: profileFilters.id,
			account_id: profileFilters.account_id,
			platform: accounts.platform,
			filter_type: profileFilters.filter_type,
			filter_key: profileFilters.filter_key,
			filter_value: profileFilters.filter_value,
			item_type: profileFilters.item_type,
			created_at: profileFilters.created_at,
		})
		.from(profileFilters)
		.innerJoin(accounts, eq(profileFilters.account_id, accounts.id))
		.where(eq(profileFilters.profile_id, profId));

	return ok({ filters: filterRows });
};

const filtersAdd = async (
	ctx: AppContext,
	uid: UserId,
	profId: ProfileId,
	input: AddFilterInput,
): Promise<Result<FilterWithPlatform, ServiceError>> => {
	const ownershipResult = await requireProfileOwnership(ctx.db, uid, profId);
	if (!ownershipResult.ok) return ownershipResult;

	const accId = accountId(input.account_id);
	const accountOwnership = await requireAccountOwnership(ctx.db, uid, accId);
	if (!accountOwnership.ok) {
		const { kind } = accountOwnership.error;
		if (kind === "not_found") return errors.notFound("account");
		return errors.forbidden("You do not own this account");
	}

	const account = await ctx.db
		.select({ platform: accounts.platform })
		.from(accounts)
		.where(eq(accounts.id, input.account_id))
		.get();

	const now = new Date().toISOString();
	const filterId = uuid();

	await ctx.db.insert(profileFilters).values({
		id: filterId,
		profile_id: profId,
		account_id: input.account_id,
		filter_type: input.filter_type,
		filter_key: input.filter_key,
		filter_value: input.filter_value,
		item_type: input.item_type ?? null,
		created_at: now,
		updated_at: now,
	});

	return ok({
		id: filterId,
		account_id: input.account_id,
		platform: account?.platform ?? null,
		filter_type: input.filter_type,
		filter_key: input.filter_key,
		filter_value: input.filter_value,
		item_type: input.item_type ?? null,
		created_at: now,
	});
};

const filtersRemove = async (
	ctx: AppContext,
	uid: UserId,
	profId: ProfileId,
	filterId: string,
): Promise<Result<void, ServiceError>> => {
	const ownershipResult = await requireProfileOwnership(ctx.db, uid, profId);
	if (!ownershipResult.ok) return ownershipResult;

	const filter = await ctx.db
		.select({ id: profileFilters.id })
		.from(profileFilters)
		.where(and(eq(profileFilters.id, filterId), eq(profileFilters.profile_id, profId)))
		.get();

	if (!filter) {
		return errors.notFound("filter");
	}

	await ctx.db.delete(profileFilters).where(eq(profileFilters.id, filterId));

	return ok(undefined);
};

// === Repo visibility (GitHub) ===

const active_github_accounts = async (ctx: AppContext, profId: ProfileId): Promise<string[]> => {
	const rows = await ctx.db
		.select({ id: accounts.id })
		.from(accounts)
		.where(and(eq(accounts.profile_id, profId), eq(accounts.platform, "github"), eq(accounts.is_active, true)));
	return rows.map((row) => row.id);
};

const repo_rules_for = async (ctx: AppContext, profId: ProfileId, account_id: string): Promise<RepoRule[]> =>
	ctx.db
		.select({
			filter_type: profileFilters.filter_type,
			filter_value: profileFilters.filter_value,
			item_type: profileFilters.item_type,
		})
		.from(profileFilters)
		.where(
			and(
				eq(profileFilters.profile_id, profId),
				eq(profileFilters.account_id, account_id),
				eq(profileFilters.filter_key, "repo"),
			),
		);

const repo_entry = (summary: GitHubRepoSummary, rules: readonly RepoRule[]): ProfileRepoVisibility => {
	const commits_visible = repo_visibility(rules, summary.full_name, "commit");
	const prs_visible = repo_visibility(rules, summary.full_name, "pull_request");
	return {
		full_name: summary.full_name,
		is_private: summary.is_private,
		pushed_at: summary.pushed_at,
		visible: commits_visible || prs_visible,
		commits: { total: summary.commits, visible: commits_visible ? summary.commits : 0, enabled: commits_visible },
		pull_requests: {
			total: summary.pull_requests,
			visible: prs_visible ? summary.pull_requests : 0,
			enabled: prs_visible,
		},
	};
};

const merge_entries = (a: ProfileRepoVisibility, b: ProfileRepoVisibility): ProfileRepoVisibility => ({
	full_name: a.full_name,
	is_private: a.is_private || b.is_private,
	pushed_at: (a.pushed_at ?? "") >= (b.pushed_at ?? "") ? a.pushed_at : b.pushed_at,
	visible: a.visible || b.visible,
	commits: {
		total: a.commits.total + b.commits.total,
		visible: a.commits.visible + b.commits.visible,
		enabled: a.commits.enabled || b.commits.enabled,
	},
	pull_requests: {
		total: a.pull_requests.total + b.pull_requests.total,
		visible: a.pull_requests.visible + b.pull_requests.visible,
		enabled: a.pull_requests.enabled || b.pull_requests.enabled,
	},
});

const by_recent_push = (a: ProfileRepoVisibility, b: ProfileRepoVisibility): number =>
	(b.pushed_at ?? "").localeCompare(a.pushed_at ?? "") || a.full_name.localeCompare(b.full_name);

/** Every repo of the profile's GitHub accounts with per-type totals and what currently renders. */
const visibilityGet = async (
	ctx: AppContext,
	uid: UserId,
	profId: ProfileId,
): Promise<Result<ProfileVisibility, ServiceError>> => {
	const ownershipResult = await requireProfileOwnership(ctx.db, uid, profId);
	if (!ownershipResult.ok) return ownershipResult;

	const repos = new Map<string, ProfileRepoVisibility>();
	for (const account_id of await active_github_accounts(ctx, profId)) {
		const [summaries, rules] = await Promise.all([
			loadGitHubRepoSummaries(ctx.backend, account_id),
			repo_rules_for(ctx, profId, account_id),
		]);
		if (!summaries.ok) return summaries;

		for (const summary of summaries.value) {
			const entry = repo_entry(summary, rules);
			const key = summary.full_name.toLowerCase();
			const existing = repos.get(key);
			repos.set(key, existing ? merge_entries(existing, entry) : entry);
		}
	}

	return ok({ repos: [...repos.values()].toSorted(by_recent_push) });
};

/** Replaces the repo's include rows on every active GitHub account of the profile; exclude rows are left alone. */
const visibilitySetRepo = async (
	ctx: AppContext,
	uid: UserId,
	profId: ProfileId,
	input: SetRepoVisibilityInput,
): Promise<Result<SetRepoVisibilityInput, ServiceError>> => {
	const ownershipResult = await requireProfileOwnership(ctx.db, uid, profId);
	if (!ownershipResult.ok) return ownershipResult;

	const account_ids = await active_github_accounts(ctx, profId);
	if (account_ids.length === 0) return errors.notFound("account");

	const rows = include_rows_for(input);
	const now = new Date().toISOString();

	for (const account_id of account_ids) {
		const existing = await ctx.db
			.select({ id: profileFilters.id, filter_value: profileFilters.filter_value })
			.from(profileFilters)
			.where(
				and(
					eq(profileFilters.profile_id, profId),
					eq(profileFilters.account_id, account_id),
					eq(profileFilters.filter_key, "repo"),
					eq(profileFilters.filter_type, "include"),
				),
			);

		for (const row of existing.filter((r) => same_repo(r.filter_value, input.repo))) {
			await ctx.db.delete(profileFilters).where(eq(profileFilters.id, row.id));
		}

		const values = rows.map(
			({ item_type }): NewProfileFilter => ({
				id: uuid(),
				profile_id: profId,
				account_id,
				filter_type: "include",
				filter_key: "repo",
				filter_value: input.repo,
				item_type,
				created_at: now,
				updated_at: now,
			}),
		);
		if (values.length > 0) await ctx.db.insert(profileFilters).values(values);
	}

	return ok({
		repo: input.repo,
		visible: input.visible,
		commits: input.commits,
		pull_requests: input.pull_requests,
	});
};

export const profile = {
	list,
	create,
	get,
	update,
	delete: remove,
	timeline,
	stats,
	filters: {
		list: filtersList,
		add: filtersAdd,
		delete: filtersRemove,
	},
	visibility: {
		get: visibilityGet,
		set_repo: visibilitySetRepo,
	},
};
