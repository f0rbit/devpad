import { profile } from "@devpad/core/services/media";
import {
	AddFilterSchema,
	CreateProfileSchema,
	profileId,
	SetRepoVisibilitySchema,
	TimelineDateSchema,
	UpdateProfileSchema,
	userId,
} from "@devpad/schema/media";
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { AppContext } from "../../../bindings.js";
import { badRequest, handleResultNoContent } from "../../../utils/response.js";
import { getAuth, getContext, handle_media_result } from "./auth-context.js";

/** `before` is an exclusive and `since` an inclusive YYYY-MM-DD bound; whole date groups per page. */
const ProfileTimelineQuerySchema = z.object({
	limit: z.coerce.number().int().min(1).max(500).optional(),
	before: TimelineDateSchema.optional(),
	since: TimelineDateSchema.optional(),
});

/** A malformed JSON body reads as `null`, which every body schema then rejects as a 400. */
const read_body = async (c: Context<AppContext>): Promise<unknown> => {
	const body: unknown = await c.req.json().catch((e: unknown) => {
		c.get("log")?.warning("profile request body was not JSON", {
			error: e instanceof Error ? e.message : String(e),
		});
		return null;
	});
	return body;
};

export const profileRoutes = new Hono<AppContext>();

profileRoutes.get("/", async (c) => {
	const auth = getAuth(c);
	const ctx = getContext(c);

	const result = await profile.list(ctx, userId(auth.user_id));
	return handle_media_result(c, result);
});

profileRoutes.post("/", async (c) => {
	const auth = getAuth(c);
	const ctx = getContext(c);

	const parseResult = CreateProfileSchema.safeParse(await read_body(c));
	if (!parseResult.success) {
		return badRequest(c, "Invalid request body", parseResult.error.flatten());
	}

	const result = await profile.create(ctx, userId(auth.user_id), parseResult.data);
	return handle_media_result(c, result, 201);
});

profileRoutes.get("/:id", async (c) => {
	const auth = getAuth(c);
	const ctx = getContext(c);
	const profId = profileId(c.req.param("id"));

	const result = await profile.get(ctx, userId(auth.user_id), profId);
	return handle_media_result(c, result);
});

profileRoutes.patch("/:id", async (c) => {
	const auth = getAuth(c);
	const ctx = getContext(c);
	const profId = profileId(c.req.param("id"));

	const parseResult = UpdateProfileSchema.safeParse(await read_body(c));
	if (!parseResult.success) {
		return badRequest(c, "Invalid request body", parseResult.error.flatten());
	}

	const result = await profile.update(ctx, userId(auth.user_id), profId, parseResult.data);
	return handle_media_result(c, result);
});

profileRoutes.delete("/:id", async (c) => {
	const auth = getAuth(c);
	const ctx = getContext(c);
	const profId = profileId(c.req.param("id"));

	const result = await profile.delete(ctx, userId(auth.user_id), profId);
	return handle_media_result(c, result);
});

profileRoutes.get("/:id/filters", async (c) => {
	const auth = getAuth(c);
	const ctx = getContext(c);
	const profId = profileId(c.req.param("id"));

	const result = await profile.filters.list(ctx, userId(auth.user_id), profId);
	return handle_media_result(c, result);
});

profileRoutes.post("/:id/filters", async (c) => {
	const auth = getAuth(c);
	const ctx = getContext(c);
	const profId = profileId(c.req.param("id"));

	const parseResult = AddFilterSchema.safeParse(await read_body(c));
	if (!parseResult.success) {
		return badRequest(c, "Invalid request body", parseResult.error.flatten());
	}

	const result = await profile.filters.add(ctx, userId(auth.user_id), profId, parseResult.data);
	return handle_media_result(c, result, 201);
});

profileRoutes.delete("/:id/filters/:filter_id", async (c) => {
	const auth = getAuth(c);
	const ctx = getContext(c);
	const profId = profileId(c.req.param("id"));
	const filterId = c.req.param("filter_id");

	const result = await profile.filters.delete(ctx, userId(auth.user_id), profId, filterId);
	return handleResultNoContent(c, result);
});

profileRoutes.get("/:id/visibility", async (c) => {
	const auth = getAuth(c);
	const ctx = getContext(c);
	const profile_id = profileId(c.req.param("id"));

	const result = await profile.visibility.get(ctx, userId(auth.user_id), profile_id);
	return handle_media_result(c, result);
});

profileRoutes.put("/:id/visibility/repos", async (c) => {
	const auth = getAuth(c);
	const ctx = getContext(c);
	const profile_id = profileId(c.req.param("id"));

	const parsed = SetRepoVisibilitySchema.safeParse(await read_body(c));
	if (!parsed.success) {
		return badRequest(c, "Invalid request body", parsed.error.flatten());
	}

	const result = await profile.visibility.set_repo(ctx, userId(auth.user_id), profile_id, parsed.data);
	return handle_media_result(c, result);
});

profileRoutes.get("/:slug/timeline", async (c) => {
	const auth = getAuth(c);
	const ctx = getContext(c);
	const { slug } = c.req.param();

	const queryResult = ProfileTimelineQuerySchema.safeParse({
		limit: c.req.query("limit"),
		before: c.req.query("before"),
		since: c.req.query("since"),
	});
	if (!queryResult.success) {
		return badRequest(c, "Invalid query parameters", queryResult.error.flatten());
	}

	const result = await profile.timeline(ctx, userId(auth.user_id), slug, queryResult.data);
	return handle_media_result(c, result);
});

profileRoutes.get("/:slug/stats", async (c) => {
	const auth = getAuth(c);
	const ctx = getContext(c);

	const result = await profile.stats(ctx, userId(auth.user_id), c.req.param("slug"));
	return handle_media_result(c, result);
});
