---
name: pulse
description: "devpad's integration with the pulse analytics Worker: proxy, client, ingest contract, log levels, dashboard, and pipeline events. Load before touching routes/v1/pulse.ts, schema/src/pulse, solid/pulse, lib/pulse.ts, lib/log.ts, or pipelines/src/providers/pulse.ts."
---

# Pulse

## Pulse Integration

devpad federates with `@f0rbit/pulse` (analytics + observability, separate Cloudflare Worker; source: `~/dev/pulse`). The integration is server-to-server only — admin keys never reach the browser.

### Auth + scope

- `api_keys.scope` enum includes `"pulse"` (added in migration `0007_add_pulse_scope.sql`). Use this scope when issuing keys for analytics access; `"all"` is a superset.
- `AppVariables.api_key_scope` is `null` for cookie-auth (browser sessions) and a scope literal (`"pulse"`, `"all"`, etc.) for API-key auth. Routes that branch on scope must handle `null`.
- `getUserAndScopeByApiKey()` in `packages/core/src/auth/keys.ts` returns both user_id and scope; auth middleware exposes scope via `c.set("api_key_scope", ...)`.

### Log levels

- devpad's severity ladder (`raw/debug/info/notice/warning/error/critical`) maps onto pulse's enum (`debug|info|warn|error|critical`) via a typed record (`PULSE_LEVEL`) derived from pulse-client's own `LogLevel` — never cast the level (`as never` once made a whole batch 422 on `POST /e`). See `packages/worker/src/lib/log.ts` + `apps/main/src/lib/pulse.ts`.

### Worker proxy — `/v1/pulse/*`

- `packages/worker/src/routes/v1/pulse.ts` is a server-to-server forwarder. It holds `pulse_internal_key` (config-injected) and forwards to `pulse_api_base` after rewriting `/v1/pulse/<rest>` → `/<rest>`.
- Ownership enforcement is per-route via `doesUserOwnProject` from `packages/core/src/services/projects.ts`. Pulse trusts whatever devpad forwards — the boundary is here, not upstream.
- API keys need scope `devpad`, `pulse` or `all` on every proxy route (`devpad` is the default type the MCP tools use).
- Cache headers are always private: `private, max-age=60` on `GET /summary | /errors | /latency`, `private, no-store` on everything else.
- `GET /api/auth/session` returns `project_id` for a project-scoped key, which pulse needs to recognise one.
- Pulse-unreachable (fetch failure or network 502) maps to 503 with `{ error: "pulse_unreachable" }`. Treat 503 as "pulse not deployed yet," not as an error in dashboard pages.

### ApiClient — `client.pulse.*`

- `client.pulse.{summary, events, errors, logs, latency}` for reads, `client.pulse.subs.*` for subscription CRUD, `client.pulse.keys.*` for ingest-key issuance. All return `ApiResult<T>` (devpad's existing wrapper).
- All methods hit devpad's `/v1/pulse/*` proxy — they do NOT call pulse directly. Public site never sees pulse's URL or admin keys.
- **`client.pulse.{summary,errors,logs,latency,events}` are Zod-validated, not `unknown`.** Schemas live in `packages/schema/src/pulse/types.ts` (`PulseSummarySchema`, `PulseErrorsResultSchema`, `PulseLogsResultSchema`, `PulseLatencyResultSchema`, `PulseEventsPageSchema`), exported via `@devpad/schema/pulse` and re-exported from `@devpad/api`. They mirror pulse's real `Summary`/`ErrorsResult`/`LogsResult`/`LatencyResult`/`EventsPage` types in `~/dev/pulse/packages/core/src/query.ts` — there is no published pulse schema package to import from, so keep these in sync by hand when pulse's query shapes change. `PulseSummary` has `{pageviews, sessions, events_total, errors, request_count, p95_latency_ms, by_day}` — **not** an invented `{totals, series}` shape (that was the root cause of a bug where the dashboard showed "no analytics data yet" for every project regardless of real data). Use `pulseSummaryHasData(summary)` for the empty-state check.
- **Rebuild `@devpad/schema` then `@devpad/api` after editing pulse schemas or `packages/api/src/api-client.ts`.** `apps/main` consumes `dist/index.d.ts`, not source. Run `cd packages/schema && bun run build && cd ../api && bun run build` before typechecking dependent packages or you'll see stale type errors.

### MCP tools

8 tools in `packages/api/src/tools.ts`: `devpad_pulse_summary`, `devpad_pulse_events`, `devpad_pulse_errors`, `devpad_pulse_logs`, `devpad_pulse_latency`, `devpad_alerts_list`, `devpad_alerts_subscribe`, `devpad_alerts_unsubscribe`, `devpad_pulse_key_create`. Same Zod schema → tool description pattern as the rest of `tools.ts`.

### Dashboard

- `apps/main/src/pages/project/[project_id]/pulse.astro` — server-rendered Astro shell with five tabs (overview / errors / logs / requests / subscriptions). Tab state is URL-driven (`?tab=...`) for deep-linkability.
- Per-tab components live in `apps/main/src/components/solid/pulse/`. Use `client:visible` for read-only tabs and `client:load` only for the subscriptions tab (which mounts an interactive form). Do NOT use `client:only="solid-js"` — server-rendering preserves the empty-state SDK install snippet and the unreachable-503 fallback.
- `apps/main/src/components/solid/project/pulse-widget.tsx` is a compact widget on the project home (KPIs + 7-day sparkline; click → `/project/[id]/pulse`).
- Empty state shows the SDK install snippet using `import.meta.env.PUBLIC_PULSE_INGEST_URL` (default `https://pulse.devpad.tools`). When adding new public-side env vars, document them here and in wrangler config.
- `EventRow.properties` (used by `pulse-errors.tsx`/`pulse-logs.tsx` for the error message/type/stacktrace and log message) is genuinely free-form JSON reported by whatever emitted the event — not part of pulse's typed contract, so those two components read it defensively using the key conventions pulse's own `~/dev/pulse/packages/core/src/channels/discord.ts` formatter uses: `properties["exception.message"]` / `properties["exception.type"]` (flat dotted keys) + a nested `properties.exception.stacktrace` for errors, `properties.message` for logs. Don't assume these keys are guaranteed — always fall back gracefully.
- `wrangler.toml`'s `DEVPAD_PROJECT_ID` (both top-level and `env.preview.vars`) is set to devpad's own pulse project (`project_3f0035e0-8530-4542-a087-75a11a419ac3`) — this gates all server-side request/log/error instrumentation in `packages/worker/src/index.ts:102`. Both envs point at the single production pulse project (pulse has no staging split); `ENVIRONMENT` on emitted events is the dimension, not a second project.
- Staging (`env.preview`) is **read-only** against production pulse: `PULSE_INTERNAL_KEY` is set on preview so the `/v1/pulse/*` proxy can read, but preview does NOT get `PULSE_DEVPAD_INGEST_KEY`/`PUBLIC_DEVPAD_PULSE_INGEST_KEY`, so neither the server worker nor the browser client can write events into production pulse (both no-op instrumentation without an ingest key).
- The proxy's `doesUserOwnProject` ownership check runs against whichever D1 the request hits — on staging that's the **preview** D1, not production's. For the staging pulse dashboard to show data, the preview D1 must contain the devpad project row under the SAME id as production (`project_3f0035e0-8530-4542-a087-75a11a419ac3`).
- Production `DEVPAD_API_KEY`s (or any devpad API key) do NOT authenticate against staging — preview has a separate D1 with its own `api_keys` table, so keys must be issued per-environment.

## Pulse Integration (Phase 11)

- Pulse ingest contract: `POST /e` with header `X-Pulse-Key: pk_*`. Body `{ project_id, events: [...] }` where each event has discriminator `name`. Vault + scaffolder template use the `custom_event` shape: `name: "event"`, per-version dimensions (`package`, `environment`, `version_id`) live inside `properties` alongside `properties.name` (pulse strips unknown top-level keys — see "Pipelines → pulse (#158)" below). See `~/dev/vault/src/pulse-emitter.ts` for canonical impl.

### Pipelines → pulse (#158)

- **Routes + auth (all verified against pulse source, not invented):** emit via `POST /e` (ingest auth = `X-Pulse-Key: pk_*` ingest key, body `{ project_id, events: [...] }`, 204 on success — `~/dev/pulse/packages/worker/src/routes/ingest.ts`, `middleware/ingest-auth.ts`); read-back via `GET /events/:project_id?ts_from=&ts_to=&limit=` + keyset `cursor` (auth = devpad API key with scope `pulse`|`all` as `Authorization: Bearer` — `~/dev/pulse/packages/worker/src/routes/query.ts`, `middleware/admin-auth.ts`). The old wiring POSTed an unauthenticated body to a non-existent `/ingest` and read a non-existent `/summary?package=…` — exactly the same two-way breakage vault's emitter had before its fix.
- **Dimensions live in `properties`, NOT top level.** Earlier docs (and the scaffolder template's `src/index.ts.hbs`, now fixed) claimed dimensions hoist to the top level; that was WRONG versus ground truth: pulse's `custom_event` Zod schema (`~/dev/pulse/packages/schema/src/validation.ts`) has only `name: "event"` + `properties` (requiring `properties.name`), and `z.object` silently STRIPS unknown top-level keys — hoisted dims never persist. The canonical emission shape (mirroring vault's `~/dev/vault/src/pulse-emitter.ts`) is `{ name: "event", properties: { name: <event kind>, package, environment, version_id, ...rest } }`. The orchestrator emitter (`packages/pipelines/src/providers/pulse.ts::to_pulse_wire_event`) follows vault; `event.stage` → `properties.environment` (the gate's stage name IS the aggregate key), `package_id`-bearing route events → `properties.package`; missing dims read as `"unknown"`. The scaffolder template's `emit_pulse` now emits the same shape; already-scaffolded packages in separate repos (`anthropic-search`, `anthropic-summarize`) need the same hand-sync.
- **≤9 events per ingest request**: `MAX_PULSE_BATCH = 9` in `packages/pipelines/src/providers/pulse.ts` — pulse 500s on batches of 10+ until its insert-chunking lands (`f0rbit/pulse#13`); also a per-POST 8KB body cap and 8KB per-event properties cap at the route. `@f0rbit/pulse-client` >= 0.0.2 (worker + browser) now enforces ≤9 events / ≤7680 B per request itself (flush chunking, concurrent-flush requeue, `captureError` 1 KB truncation, optional `max_field_bytes`); devpad's own 1 KB truncation in `packages/worker/src/lib/log.ts` is now redundant but harmless. The orchestrator's `PulseEmitter` API is single-event, so the constant + pure `chunk_events` helper are the contract (any future batch path funnels through `send_pulse_events`).
- **Summary read-back limitation**: pulse's `GET /summary/:project_id` accepts ONLY a `range` param (`24h|7d|30d|90d|<from>-<to>`) — no package/environment/version_id filters (the old `/summary?package=` query could never have worked even with the right route). The analysis gate's summary client instead reads `/events` bounded (≤2 pages × 500 events, `EVENTS_PAGE_LIMIT`/`EVENTS_MAX_PAGES`) and filters client-side by the `properties` dimension triple, then aggregates into the existing `MetricSnapshot`. Untagged rows are excluded, not folded into "unknown".
- **Metric-name mapping** for `pipeline_analysis_template.threshold_dsl`: `events_total`, `pageviews`, `sessions`, `request_count`, `errors`, `request_rate` (per minute), `error_rate` (errors/request_count; 1 when only errors, 0 when neither → traffic-starved windows don't hard-fail), `latency_p95_ms` (over `properties.duration_ms` of request rows). Workload request/error traffic only counts when the workload emits into the SAME pulse project carrying the same `properties.*` dimensions.
- **Orchestrator env vars** (`packages/pipelines/src/bindings.ts`, all OPTIONAL — never in `require_deploy_secret`; unbound observability degrades to a no-op emitter + typed `not_configured` summary so analysis gates keep their fail-open-with-reason behaviour): `PULSE_PROJECT_ID` (plain var — pulse project receiving events, must match the ingest key's project), `PULSE_INGEST_KEY` (Secrets Store secret — `pk_*` plaintext), `PULSE_READ_KEY` (Secrets Store secret — devpad API key with scope `pulse`). `infra.ts` binds all three conditionally on env presence (same shared `default_secrets_store`); consciously accepts the "env var disappears → binding silently deleted" path the required secrets guard against.
- **Roundtrip check**: `bun run pipelines:pulse-check` → `packages/pipelines/scripts/pulse-roundtrip-check.ts`. Env: `PULSE_URL`, `PULSE_PROJECT_ID`, `PULSE_INGEST_KEY`, `PULSE_READ_KEY`. POSTs one nonce-tagged event to `/e` and reads it back via `/events/:project_id` (single bounded wait + max two reads). Key values are redacted (`xxxx…(N chars)`), never printed. Needs `packages/pipelines/scripts/**` in that package's tsconfig `include` for projectService (and the `no-console: off` override in root `eslint.config.ts` — terminal-output script, same class as `scripts/d1-migration-check.ts`).
