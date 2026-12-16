import type { AppConfig } from "../bindings.js";

/**
 * The devpad GitHub App's slug for task reads that serve the wire, so a
 * mirrored issue's `trusted_author` can count the App's own bot. `null` when
 * the App is unconfigured — trust then rests on `author_association` alone.
 */
export const app_slug_of = (config: AppConfig): string | null =>
	"kind" in config.github_app ? null : config.github_app.slug;
