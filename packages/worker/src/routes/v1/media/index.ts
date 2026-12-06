import { Hono } from "hono";
import type { AppContext } from "../../../bindings.js";
import { requireAuth } from "../../../middleware/auth.js";
import { media_scope_guard } from "../../../middleware/media-scope.js";
import { authRoutes } from "./auth.js";
import { media_request_guard } from "./auth-context.js";
import { connectionRoutes } from "./connections.js";
import { credentialRoutes } from "./credentials.js";
import { profileRoutes } from "./profiles.js";
import { timelineRoutes } from "./timeline.js";

const app = new Hono<AppContext>();

// Guards are path-scoped, never `*`: this router mounts at the shared
// `/api/v1` root, so a wildcard would also catch unmatched non-media paths.
// Hono's `/x/*` also matches the bare `/x`.
const MEDIA_PREFIXES = ["/timeline", "/connections", "/credentials", "/profiles"] as const;

for (const prefix of MEDIA_PREFIXES) {
	app.use(`${prefix}/*`, requireAuth, media_scope_guard, media_request_guard);
}

app.route("/timeline", timelineRoutes);
app.route("/connections", connectionRoutes);
app.route("/credentials", credentialRoutes);
app.route("/profiles", profileRoutes);

export { authRoutes };
export default app;
