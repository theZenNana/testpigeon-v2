#!/usr/bin/env bash
# Starts tools/review-pack.ts, which has the options. The current directory is in the repository under review.
set -euo pipefail
exec node "$(dirname "${BASH_SOURCE[0]}")/review-pack.ts" "$@"
