#!/usr/bin/env bash
# Starts tools/kit-sync.ts, which documents the options.
set -euo pipefail
exec node "$(dirname "${BASH_SOURCE[0]}")/kit-sync.ts" "$@"
