#!/usr/bin/env bash
# `ship <pr#>` — CI poll → merge → wait for deploy → smoke (verification-hardening 3.7).
# Args pass through to ~/.config/opencode/tools/ship; smoke runs against production on success.
set -euo pipefail
~/.config/opencode/tools/ship --deploy "$@" && bun run smoke --target main
