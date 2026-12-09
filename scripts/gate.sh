#!/bin/bash
set -e

echo "Checking lint manifest drift..."
bunx f0rbit-lint check

echo "Running repo-wide typecheck..."
bun run typecheck

echo "Building packages..."
cd packages/schema && bun run build && cd ../..
cd packages/api && bun run build && cd ../..
cd packages/cli && bun run build && cd ../..
cd packages/mcp && bun run build && cd ../..

echo "Building unified worker..."
bun run build:worker

echo "Linting migrations..."
bun run db:migration-lint

echo "Checking migration rebuild safety..."
bun run db:migration-check

echo "Running config preflight (static, no network)..."
bun run config:preflight --worker main --env production
bun run config:preflight --worker main --env preview
bun run config:preflight --worker orchestrator --env production

echo "Running unit tests..."
DATABASE_FILE=./test.db NODE_ENV=test bun run test:unit

echo "Checking island boundaries..."
bun scripts/check-island-boundaries.ts

echo "Checking UI ratchets (tokens, style literals, class collisions)..."
bun scripts/check-tokens.ts
bun scripts/check-style-literals.ts
bun scripts/check-class-collisions.ts

echo "Checking inArray batching (D1 100-param limit)..."
bun scripts/check-inarray-batched.ts

echo "Running script tests..."
bun run test:scripts

echo "Running census bookkeeping tests..."
bun run test:census

echo "Running integration tests..."
DATABASE_FILE=./test.db NODE_ENV=test bun run test:integration

# Runtime suites (verification-hardening phase 4): the BUILT bundles in
# workerd. The unified worker was built above; the `:run` runners never
# rebuild, and the harness refuses a bundle older than its sources.
echo "Building orchestrator bundle..."
bun run build:orchestrator

echo "Running workerd harness self-checks..."
bun run test:runtime:run

echo "Running integration tests on workerd (built bundle, real D1)..."
bun run test:integration:workerd:run

echo "Running orchestrator lifecycle tests on workerd..."
bun run test:pipelines:workerd:run

echo "Running render crawl (built bundle, every page)..."
bun run test:render:run

echo "Running lint..."
bun run lint
bun run lint:sh
bun run lint:actions
bun run fmt:check

echo "Gate passed."
