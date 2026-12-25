#!/usr/bin/env bash
# Oracolul diferențial pe un binar anume: vectorii scriși de regulile vechi din TypeScript și testele de protocol.
# Fără argumente construiește întâi binarul din surse. Nu instalează nimic și nu sare peste niciun test.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
[ $# -gt 0 ] || tools/b build //core:tp2_core
bin=$(realpath "${1:-.bazel/bin/core/tp2_core}")
sha=${2:-$(sha256sum "$bin" | cut -d' ' -f1)}
cd ..
exec env TP2_REQUIRE_BINARY=1 TP2_RATTLE_BIN="$bin" TP2_RATTLE_SHA="$sha" \
    pnpm exec tsx --test console/rattle.test.ts console/rattle-vectors.test.ts
