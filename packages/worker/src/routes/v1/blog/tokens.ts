import { type CreatedToken, createTokenService, type SanitizedToken } from "@devpad/core/services/blog";
import { AccessKeyCreateSchema, AccessKeyUpdateSchema } from "@devpad/schema/blog";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { z } from "zod";
import type { AppContext } from "../../../bindings.js";
import { require_mint_scope } from "../../../middleware/scope-guard.js";
import { response, valid } from "../../../utils/response.js";
import { withAuth } from "./auth.js";

export type { CreatedToken, SanitizedToken };

const TokenIdSchema = z.object({
	id: z.string().min(1),
});

export const tokensRouter = new Hono<AppContext>();

tokensRouter.get(
	"/",
	withAuth(async (c, user, ctx) => {
		const service = createTokenService({ db: ctx.db });
		const result = await service.list(user.id);
		return response.with(c, result, (tokens) => ({ tokens }));
	}),
);

// A blog token is an API key, so issuing or re-enabling one follows the key-creation rule.
const require_blog_mint = require_mint_scope("blog");

tokensRouter.post(
	"/",
	require_blog_mint,
	zValidator("json", AccessKeyCreateSchema),
	withAuth(async (c, user, ctx) => {
		const data = valid(c, "json") as z.infer<typeof AccessKeyCreateSchema>;
		const service = createTokenService({ db: ctx.db });
		const result = await service.create(user.id, data);
		return response.result(c, result, 201);
	}),
);

tokensRouter.put(
	"/:id",
	require_blog_mint,
	zValidator("param", TokenIdSchema),
	zValidator("json", AccessKeyUpdateSchema),
	withAuth(async (c, user, ctx) => {
		const { id } = valid(c, "param") as z.infer<typeof TokenIdSchema>;
		const data = valid(c, "json") as z.infer<typeof AccessKeyUpdateSchema>;
		const service = createTokenService({ db: ctx.db });
		const result = await service.update(user.id, id, data);
		return response.result(c, result);
	}),
);

tokensRouter.delete(
	"/:id",
	zValidator("param", TokenIdSchema),
	withAuth(async (c, user, ctx) => {
		const { id } = valid(c, "param") as z.infer<typeof TokenIdSchema>;
		const service = createTokenService({ db: ctx.db });
		const result = await service.delete(user.id, id);
		return response.empty(c, result);
	}),
);
