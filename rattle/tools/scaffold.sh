#!/usr/bin/env bash
# Starts tools/scaffold.ts, which documents the options.
set -euo pipefail
exec node "$(dirname "${BASH_SOURCE[0]}")/scaffold.ts" "$@"
