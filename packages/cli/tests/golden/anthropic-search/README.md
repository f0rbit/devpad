# anthropic-search

Pipeline-managed Cloudflare Worker, scaffolded by `devpad pipelines init`.

## Quick start

```sh
bun install
bun dev
```

The default route exposes `/health` and `/version`. Add your own handlers
in `src/index.ts`.

## Shipping a change

GitHub Actions does not test pull requests. The gate runs on your machine,
in this order:

```sh
git push           # push the branch and open a PR
ci signoff         # runs `bun run gate`, posts the `signoff` status
ship <pr#>         # merges once `signoff` is green
```

A merge to `main` runs `.github/workflows/deploy.yml`, which builds and
deploys without re-running the tests.

## Deployment

Promotion is owned by the devpad pipelines orchestrator. To trigger a
run by hand:

```sh
devpad pipelines run anthropic-search
```

To approve a gated stage:

```sh
devpad pipelines approve <run-id> <stage>
```

Read `AGENTS.md` for the full operating manual.
