#!/bin/bash
# The whole verification suite: `ci signoff` runs it locally and the nightly runs it on a clean runner.
set -e

# CI semantics everywhere: Playwright retries once, fails on flakes and never reuses a running server;
# bun test rejects `.only`; vite does not exit when stdin is closed (`ci signoff` has none).
export CI=true

# Tests must not see the developer's account: the CLI reads these before anything a test fakes.
for name in "${!DEVPAD_@}"; do unset "$name"; done

port_busy() {
  (exec 3<> "/dev/tcp/127.0.0.1/$1") 2> /dev/null || (exec 3<> "/dev/tcp/::1/$1") 2> /dev/null
}

# The suites use fixed ports, so a server already there would be tested instead of this checkout.
require_free_ports() {
  for port in "$@"; do
    if port_busy "$port"; then
      echo "gate: port $port is in use. Stop that server and run the gate again." >&2
      exit 1
    fi
  done
}

# Inherited by everything the gate starts, which tells its own servers apart from any started meanwhile.
export DEVPAD_GATE_RUN="$$-$RANDOM"

# Playwright starts each dev server in its own process group, so killing the gate's group misses them.
stop_e2e_servers() {
  for port in 3000 3001; do
    for pid in $(lsof -t -nP -iTCP:"$port" -sTCP:LISTEN 2> /dev/null); do
      if ps eww -o command= -p "$pid" 2> /dev/null | tr ' ' '\n' | grep -qx "DEVPAD_GATE_RUN=$DEVPAD_GATE_RUN"; then
        kill "$pid" 2> /dev/null || true
      fi
    done
  done
}

echo "Checking the lockfile is current..."
bun install --frozen-lockfile

echo "Checking gate prerequisites..."
for tool in shellcheck actionlint lsof; do
  if ! command -v "$tool" > /dev/null; then
    echo "gate: $tool is not installed (macOS: brew install $tool)" >&2
    exit 1
  fi
done
if ! bun -e 'process.exit(require("node:fs").existsSync(require("playwright").chromium.executablePath()) ? 0 : 1)'; then
  echo "gate: Playwright Chromium is not installed (bunx playwright install chromium)" >&2
  exit 1
fi
require_free_ports 3000 3001 3793

# Seconds each, so a formatting slip fails before the slow suites.
echo "Checking formatting, shell scripts and workflows..."
bun run fmt:check
bun run lint:sh
bun run lint:actions

echo "Checking lint manifest drift..."
bunx f0rbit-lint check

echo "Running repo-wide typecheck..."
bun run typecheck

echo "Building packages..."
cd packages/schema && bun run build && cd ../..
cd packages/api && bun run build && cd ../..
cd packages/cli && bun run build && cd ../..
cd packages/mcp && bun run build && cd ../..

# With the package builds above this is every workspace build, made with production env; the suites below
# all run against these bundles.
echo "Building unified worker..."
NODE_ENV=production PUBLIC_API_SERVER_URL=https://devpad.tools/api/v1 bun run build:worker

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

echo "Running screenshot census checks (built bundles)..."
bun run census:check:run

echo "Running E2E..."
require_free_ports 3000 3001
trap stop_e2e_servers EXIT
# A fresh database, as on a clean runner: rows left by earlier runs change what the specs see.
rm -f database/test.db database/test.db-shm database/test.db-wal
bun run e2e:ci

echo "Gate passed."
