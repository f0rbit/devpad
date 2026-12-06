import { z } from "zod";

import { PlatformSchema } from "./platforms.js";
import { TimelineTypeSchema } from "./timeline.js";

const slugRegex = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const SlugSchema = z
	.string()
	.min(3, "Slug must be at least 3 characters")
	.max(50, "Slug must be at most 50 characters")
	.regex(slugRegex, "Slug must be lowercase alphanumeric with hyphens, no leading/trailing hyphens");

export const CreateProfileSchema = z.object({
	slug: SlugSchema,
	name: z.string().min(1, "Name is required").max(100, "Name must be at most 100 characters"),
	description: z.string().max(500, "Description must be at most 500 characters").optional(),
	theme: z.string().max(50).optional(),
});

export const UpdateProfileSchema = z.object({
	slug: SlugSchema.optional(),
	name: z.string().min(1).max(100).optional(),
	description: z.string().max(500).nullable().optional(),
	theme: z.string().max(50).nullable().optional(),
});

export const FilterTypeSchema = z.enum(["include", "exclude"]);
export const FilterKeySchema = z.enum(["repo", "subreddit", "keyword", "twitter_account"]);

export const FilterItemTypeSchema = TimelineTypeSchema.extract(["commit", "pull_request"]);
export type FilterItemType = z.infer<typeof FilterItemTypeSchema>;

export const AddFilterSchema = z.object({
	account_id: z.string(),
	filter_type: FilterTypeSchema,
	filter_key: FilterKeySchema,
	filter_value: z.string().min(1, "Filter value is required").max(200, "Filter value too long"),
	item_type: FilterItemTypeSchema.optional(),
});

export const SetRepoVisibilitySchema = z
	.object({
		repo: z.string().min(1, "Repo is required").max(200, "Repo name too long"),
		visible: z.boolean(),
		commits: z.boolean(),
		pull_requests: z.boolean(),
	})
	.refine((input) => !input.visible || input.commits || input.pull_requests, {
		message: "A visible repo must include at least one of commits or pull_requests",
	})
	.refine((input) => input.visible || (!input.commits && !input.pull_requests), {
		message: "commits and pull_requests must both be off when the repo is not visible",
	});

/** `enabled` is what the stored rules say for this item type, independent of how many items exist. */
export const RepoItemVisibilitySchema = z.object({
	total: z.number(),
	visible: z.number(),
	enabled: z.boolean(),
});

export const ProfileRepoVisibilitySchema = z.object({
	full_name: z.string(),
	is_private: z.boolean(),
	pushed_at: z.string().nullable(),
	visible: z.boolean(),
	commits: RepoItemVisibilitySchema,
	pull_requests: RepoItemVisibilitySchema,
});

export const ProfileVisibilitySchema = z.object({
	repos: z.array(ProfileRepoVisibilitySchema),
});

/** One row of `GET /connections?profile_id=` — the account's id is `account_id`, never `id`. */
export const MediaConnectionSchema = z.object({
	account_id: z.string(),
	profile_id: z.string(),
	platform: PlatformSchema,
	platform_username: z.string().nullable(),
	is_active: z.boolean().nullable(),
	last_fetched_at: z.string().nullable(),
	created_at: z.string(),
	settings: z.record(z.string(), z.unknown()).optional(),
});

export const MediaConnectionsResponseSchema = z.object({
	accounts: z.array(MediaConnectionSchema),
});

/** `POST /connections` body: just the new account's ids. */
export const MediaConnectionCreatedSchema = z.object({
	account_id: z.string(),
	profile_id: z.string(),
});

/** `PATCH /connections/:id` body: the raw updated account row rides under `connection`. */
export const MediaConnectionStatusSchema = z.object({
	success: z.boolean(),
	connection: z.object({ id: z.string(), is_active: z.boolean().nullable() }).passthrough(),
});

export type CreateProfileInput = z.infer<typeof CreateProfileSchema>;
export type MediaConnection = z.infer<typeof MediaConnectionSchema>;
export type MediaConnectionCreated = z.infer<typeof MediaConnectionCreatedSchema>;
export type MediaConnectionStatus = z.infer<typeof MediaConnectionStatusSchema>;
export type UpdateProfileInput = z.infer<typeof UpdateProfileSchema>;
export type AddFilterInput = z.infer<typeof AddFilterSchema>;
export type FilterType = z.infer<typeof FilterTypeSchema>;
export type FilterKey = z.infer<typeof FilterKeySchema>;
export type SetRepoVisibilityInput = z.infer<typeof SetRepoVisibilitySchema>;
export type RepoItemVisibility = z.infer<typeof RepoItemVisibilitySchema>;
export type ProfileRepoVisibility = z.infer<typeof ProfileRepoVisibilitySchema>;
export type ProfileVisibility = z.infer<typeof ProfileVisibilitySchema>;
