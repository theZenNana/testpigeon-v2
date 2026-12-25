#!/usr/bin/env bash
# Project-level PR boundary check: runs the kit's check-pr.sh and also freezes the console adapter, its reference tests,
# and the oracle-runner wrapper that sit outside rattle/tools/.
# Usage: scripts/check-pr.sh --base=<ref> [--head=<ref>] [--mode=auto|promise|impl] [--json]
set -euo pipefail
repo=$(git rev-parse --show-toplevel)
cd "$repo"

base='' head='HEAD' mode='auto'
for arg in "$@"; do
    case $arg in
    --base=*) base=${arg#--base=} ;;
    --head=*) head=${arg#--head=} ;;
    --mode=*) mode=${arg#--mode=} ;;
    esac
done

out=$(mktemp)
err=$(mktemp)
trap 'rm -f "$out" "$err"' EXIT

code=0
bash rattle/tools/check-pr.sh "$@" >"$out" 2>"$err" || code=$?
if [ "$code" -eq 2 ] || [ -z "$base" ]; then
    cat "$out"
    cat "$err" >&2
    exit "${code:-2}"
fi

from=$(git merge-base "$base" "$head")
protected=(
    console/rattle-transport.ts
    console/rattle.test.ts
    console/rattle-vectors.test.ts
    rattle/tests/oracle-runner
    scripts/oracle-root.ts
    scripts/check-pr.sh
    scripts/check-pr.test.ts
)
refused=()
while IFS= read -r -d '' path; do
    for frozen in "${protected[@]}"; do
        if [ "$path" = "$frozen" ]; then
            refused+=("$path changes only by the maintainer's hand")
        fi
    done
done < <(git diff -z --no-renames --name-only "$from" "$head")

if [ ${#refused[@]} -gt 0 ]; then
    for msg in "${refused[@]}"; do
        echo "check-pr: refused, $msg" >&2
    done
    echo "check-pr: REFUSED, mode $mode, ${#refused[@]} reasons" >&2
    exit 1
fi

cat "$out"
cat "$err" >&2
exit "$code"
