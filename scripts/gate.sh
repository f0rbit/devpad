#!/bin/bash
# The whole verification suite: `ci signoff` runs it locally and the nightly runs it on a clean runner.
# `--quick` runs the cheap subset for checking one unit of work; it is not the release gate.
set -e

case "$#:${1-}" in
  0:) quick=0 ;;
  1:--quick) quick=1 ;;
  *)
    echo "usage: bash scripts/gate.sh [--quick]" >&2
    exit 2
    ;;
esac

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
  for port in "$DEVPAD_TEST_APP_PORT" "$DEVPAD_TEST_API_PORT"; do
    for pid in $(lsof -t -nP -iTCP:"$port" -sTCP:LISTEN 2> /dev/null); do
      if ps eww -o command= -p "$pid" 2> /dev/null | tr ' ' '\n' | grep -qx "DEVPAD_GATE_RUN=$DEVPAD_GATE_RUN"; then
        kill "$pid" 2> /dev/null || true
      fi
    done
  done
}

timings=""
current=""
started=0
e2e_started=0

record_step() {
  local took=$((SECONDS - started))
  echo "[${took}s] $current"
  timings="$timings$took $current"$'\n'
  current=""
}

print_slowest() {
  echo "Slowest steps:"
  printf '%s' "$timings" | sort -rn | head -n 5 | while read -r took name; do
    echo "  ${took}s  $name"
  done
}

# Called bare, never in a condition, so `set -e` still applies inside the step.
step() {
  current="$1"
  shift
  started=$SECONDS
  echo "$current..."
  "$@"
  record_step
}

full_step() {
  [ "$quick" -eq 0 ] || return 0
  step "$@"
}

quick_step() {
  [ "$quick" -eq 1 ] || return 0
  step "$@"
}

on_exit() {
  local status=$?
  if [ "$e2e_started" -eq 1 ]; then stop_e2e_servers; fi
  if [ -n "$current" ]; then
    record_step
    print_slowest
  fi
  exit "$status"
}
trap on_exit EXIT

# A free block of test ports for this run, starting at the checkout's own (tests/shared/ports.ts).
choose_ports() {
  local ports
  ports="$(bun tests/shared/ports.ts)"
  read -r DEVPAD_TEST_APP_PORT DEVPAD_TEST_API_PORT DEVPAD_TEST_STUB_PORT <<< "$ports"
  export DEVPAD_TEST_APP_PORT DEVPAD_TEST_API_PORT DEVPAD_TEST_STUB_PORT
  echo "Test ports: app $DEVPAD_TEST_APP_PORT, api $DEVPAD_TEST_API_PORT, pipelines stub $DEVPAD_TEST_STUB_PORT"
}

check_prerequisites() {
  local tools="shellcheck actionlint"
  if [ "$quick" -eq 0 ]; then tools="$tools lsof"; fi
  for tool in $tools; do
    if ! command -v "$tool" > /dev/null; then
      echo "gate: $tool is not installed (macOS: brew install $tool)" >&2
      exit 1
    fi
  done
  # The root bunfig preload binds these two for every `bun test` run from the repo root.
  require_free_ports "$DEVPAD_TEST_API_PORT" "$DEVPAD_TEST_STUB_PORT"
  [ "$quick" -eq 0 ] || return 0
  if ! bun -e 'process.exit(require("node:fs").existsSync(require("playwright").chromium.executablePath()) ? 0 : 1)'; then
    echo "gate: Playwright Chromium is not installed (bunx playwright install chromium)" >&2
    exit 1
  fi
  require_free_ports "$DEVPAD_TEST_APP_PORT"
}

check_formatting() {
  bun run fmt:check
  bun run lint:sh
  bun run lint:actions
}

build_package() {
  (cd "packages/$1" && bun run build)
}

build_packages() {
  build_package schema
  build_package api
  build_package cli
  build_package mcp
}

config_preflight() {
  bun run config:preflight --worker main --env production
  bun run config:preflight --worker main --env preview
  bun run config:preflight --worker orchestrator --env production
}

check_ui_ratchets() {
  bun scripts/check-tokens.ts
  bun scripts/check-style-literals.ts
  bun scripts/check-class-collisions.ts
}

run_e2e() {
  require_free_ports "$DEVPAD_TEST_APP_PORT" "$DEVPAD_TEST_API_PORT"
  e2e_started=1
  # A fresh database, as on a clean runner: rows left by earlier runs change what the specs see.
  rm -f database/test.db database/test.db-shm database/test.db-wal
  bun run e2e:ci
}

step "Checking the lockfile is current" bun install --frozen-lockfile
step "Choosing test ports" choose_ports
step "Checking gate prerequisites" check_prerequisites
# Seconds each, so a formatting slip fails before the slow suites.
step "Checking AGENTS.md size" bun scripts/check-agents-size.ts
step "Checking formatting, shell scripts and workflows" check_formatting
step "Checking lint manifest drift" bunx f0rbit-lint check
step "Running repo-wide typecheck" bun run typecheck
step "Building packages" build_packages
# With the package builds above this is every workspace build, made with production env; the suites below
# all run against these bundles.
full_step "Building unified worker" env NODE_ENV=production PUBLIC_API_SERVER_URL=https://devpad.tools/api/v1 bun run build:worker
step "Linting migrations" bun run db:migration-lint
step "Checking migration rebuild safety" bun run db:migration-check
full_step "Running config preflight (static, no network)" config_preflight
step "Running unit tests" env DATABASE_FILE=./test.db NODE_ENV=test bun run test:unit
step "Checking island boundaries" bun scripts/check-island-boundaries.ts
step "Checking for hard-coded test ports" bun scripts/check-test-ports.ts
step "Checking UI ratchets (tokens, style literals, class collisions)" check_ui_ratchets
step "Checking inArray batching (D1 100-param limit)" bun scripts/check-inarray-batched.ts
step "Running script tests" bun run test:scripts
full_step "Running census bookkeeping tests" bun run test:census
full_step "Running integration tests" env DATABASE_FILE=./test.db NODE_ENV=test bun run test:integration
# Runtime suites (verification-hardening phase 4): the BUILT bundles in
# workerd. The unified worker was built above; the `:run` runners never
# rebuild, and the harness refuses a bundle older than its sources.
full_step "Building orchestrator bundle" bun run build:orchestrator
full_step "Running workerd harness self-checks" bun run test:runtime:run
full_step "Running integration tests on workerd (built bundle, real D1)" bun run test:integration:workerd:run
full_step "Running orchestrator lifecycle tests on workerd" bun run test:pipelines:workerd:run
full_step "Running render crawl (built bundle, every page)" bun run test:render:run
full_step "Running lint" bun run lint
quick_step "Linting changed files (errors only)" bun run lint:changed
full_step "Running screenshot census checks (built bundles)" bun run census:check:run
full_step "Running E2E" run_e2e

print_slowest
if [ "$quick" -eq 1 ]; then
  echo "Quick gate passed. This is NOT the release gate: skipped the unified worker and orchestrator builds, config preflight, census bookkeeping and screenshot census, integration tests, workerd suites, render crawl, E2E (with the app port and Chromium checks) and the full lint. Run 'bun run gate' before signoff."
else
  echo "Gate passed."
fi
