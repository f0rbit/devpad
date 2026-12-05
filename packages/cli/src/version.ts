import package_json from "../package.json";

/**
 * The CLI's user-facing version, read straight from package.json (#185 — the
 * old hard-coded `program.version("0.1.0")` never tracked releases).
 *
 * `bun build` inlines this JSON import into `dist/index.js` at bundle time,
 * and the publish workflow (`publish-packages.yml`) runs
 * `scripts/sync-versions.js` — which rewrites package.json's version —
 * BEFORE `bun run build`, so the published binary reports the published
 * version. Never replace this with a runtime fs read: a bundled binary has
 * no package.json next to it.
 */
export const cli_version: string = package_json.version;
