# gradual-analysis

Pipeline-managed Cloudflare Worker. The deployment lifecycle is owned by
the devpad pipelines orchestrator — this repo's `pipeline.ts` declares
how runs roll out, but **does not deploy directly**.

## Hard rules

- **Don't deploy manually.** No `wrangler deploy`, no
  `wrangler versions deploy`. The orchestrator promotes between stages
  based on `pipeline.ts`. Use `devpad pipelines run gradual-analysis` to
  trigger a run; use `devpad pipelines approve <run-id> <stage>` if a
  transition needs human gating.
- **All Anthropic calls go through `env.ANTHROPIC`.** This Worker holds
  no Anthropic API key. The vault Worker (separate Cloudflare account,
  separate repo at `~/dev/vault`) is the only system that does. Direct
  `fetch('https://api.anthropic.com/...')` calls will be rejected at
  build time by the lint rule and at runtime by network egress.
- **All observability goes through `env.PULSE`.** Don't `console.log`
  for anything you'd want to query later — emit a structured pulse event
  instead.
- **Grants registry is the source of truth.** Adding a scope to
  `grants.ts` does NOT auto-approve it. Run `devpad pipelines run` and
  watch the grants UI for the approval prompt.
- **The orchestrator preserves the bindings your `infra.ts` declares
  when it promotes (#160)**: before each promotion it reads the
  bindings live on the target script and re-sends them with the
  platform set (`ANTHROPIC`/`PULSE`/`CALLER_*`) overlaid on top.
  Secrets ride `keep_bindings` — never re-sent explicitly. Your scripts
  must exist in Cloudflare before the first orchestrated run (create
  them once with your alchemy deploy); the orchestrator refuses to
  bootstrap workers with a clear `script_not_found` error rather than
  silently shipping a version without your bindings.
- **Packages with their own infra should prefer `deploy_mode: external`.**
  While orchestrated mode preserves your existing bindings on every
  promotion (see above), it never _provisions_ new bindings — a
  binding declared in `infra.ts` but not yet live on Cloudflare won't
  appear on promoted versions. Solutions that add, rename, or re-edge
  bindings between deploys fit `deploy_mode: "external"` (see issue
  #159): CI owns the deploy via alchemy, and the orchestrator gates +
  records instead of touching the Worker.

## Layout

```
gradual-analysis/
├── src/
│   ├── index.ts       # WorkerEntrypoint with /health and /version
│   └── env.ts         # Typed bindings (ANTHROPIC, PULSE)
├── infra.ts           # Alchemy declaration — Worker + service bindings
├── pipeline.ts        # Rollout + gate overrides via extendTemplate
├── grants.ts          # Upstream scopes per stage
├── wrangler.jsonc     # Wrangler-local dev only; CI uses infra.ts
├── e2e/               # Playwright tests against the live Worker URL
└── .github/
    ├── ci.json        # Gate command + required status checks
    └── workflows/     # Deploy: build → upload artifacts → start pipeline run
```

## Local dev

```sh
bun install
bun dev               # wrangler dev on :8787
bun test              # bun test
bun e2e               # playwright against http://127.0.0.1:8787
```

## Lint & format

This package ships `@f0rbit/lint` — the same two-layer toolchain every
f0rbit repo uses: oxlint is the fast syntactic gate, a thin typed ESLint
layer (`eslint.config.ts`) catches the rest, and oxfmt owns all
formatting.

```sh
bun run lint       # oxlint . && eslint .
bun run lint:fix   # oxlint --fix . && eslint --fix .
bun run fmt        # oxfmt .
bun run fmt:check  # oxfmt --check . (part of the gate)
```

- **oxfmt owns formatting.** Don't hand-format — run `bun run fmt`
  before committing.
- **Repo-specific exceptions go in `eslint.config.ts`'s `overrides`
  array**, scoped by `files`, with a comment explaining why — never an
  inline `eslint-disable` without one.
- `.oxlintrc.json` and `.oxfmtrc.json` are byte-copies of the canonical
  `@f0rbit/oxlint-config` / `@f0rbit/oxfmt-config` shapes. Don't hand-edit
  `.oxfmtrc.json` — oxfmt has no `extends`, so drift is only fixable by
  re-copying the canonical file.

## Shipping a change

GitHub Actions does not test pull requests. The order is:

1. Push the branch and open a PR.
2. `ci signoff` runs `bun run gate` (typecheck, lint, format check, tests,
   build) on your machine and posts the `signoff` status for that commit.
3. `ship <pr#>` merges once `signoff` is green.

Anything that must pass before a deploy belongs in the `gate` script.

## Deploy flow (`.github/workflows/deploy.yml`, push to `main`)

1. `bun install`
2. `bun run build` → bundle to `dist/`
3. Upload the bundle, `infra.ts`, `pipeline.ts` and `grants.ts` to corpus
   (version-set manifest)
4. POST to the orchestrator's `/runs` endpoint with the manifest ID

The workflow does not re-run tests. Promotion past staging is the
orchestrator's job, not the YAML's.

## Rollout

This scaffold defaulted to `gradual` rollout, gated by `analysis`
on every transition. Edit `pipeline.ts` to override per-stage —
`extendTemplate` returns a typed `Result`, so a typo in a stage name or
transition key is a compile error rather than a silent no-op.
