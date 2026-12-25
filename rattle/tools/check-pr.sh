#!/usr/bin/env bash
# Starts tools/check-pr.ts, which has the options. The current directory is in the repository under review.
set -euo pipefail
exec node "$(dirname "${BASH_SOURCE[0]}")/check-pr.ts" "$@"
