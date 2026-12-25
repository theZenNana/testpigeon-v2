#!/usr/bin/env bash
# The boundary between a logic PR and an implementation PR. Run it from a checkout of the base branch, with the current
# directory in the repository under review: a PR cannot change its own judge.
#   promise  changes rules: specs/, lemmas/, src/ and proofs/, with tests in exactly the same domains, and nothing in the
#            console. It prints the vectors that are new or have another answer, for the reviewer to go through
#   impl     changes the console or the bodies of functions: signatures, contracts and reference tests stay, and so do
#            src/lib.rt under rules/, the console's rattle*.test.ts, the transport that starts the binary, proofs/Impls.antt,
#            which the contracts step reads, package.json and this script's own test
#   auto     promise if the PR touches specs/, lemmas/ or tests/ in rattle/, otherwise impl
# The judged tree is the --head commit, extracted whole into a temporary directory; the working tree does not count.
# The tools, .bazelrc, core/src/main.rt, core/manifest.sha256 and the workflow pass in neither mode: the maintainer
# integrates them by hand, and only the gate writes the manifest.
set -euo pipefail
tools=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
refuse() { echo "check-pr: respins, $*" >&2; exit 1; }

mode=auto base='' head=HEAD
for arg in "$@"; do
    case $arg in
    --mode=promise | --mode=impl | --mode=auto) mode=${arg#*=} ;;
    --base=*) base=${arg#*=} ;;
    --head=*) head=${arg#*=} ;;
    *) echo "Folosire: check-pr.sh [--mode=auto|promise|impl] --base=<ref> [--head=<ref>]" >&2; exit 2 ;;
    esac
done
[ -n "$base" ] || { echo "check-pr: lipsește --base=<ref>" >&2; exit 2; }

cd "$(git rev-parse --show-toplevel)"
for ref in "$base" "$head"; do
    git rev-parse --verify --quiet "$ref^{commit}" >/dev/null || refuse "referință necunoscută: $ref"
done
head=$(git rev-parse "$head^{commit}")
from=$(git merge-base "$base" "$head") || refuse "fără strămoș comun cu $base"

# --no-renames: a rename shows as a deletion and an addition, so both paths are checked.
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
git diff -z --no-renames --name-status "$from" "$head" >"$work/list"
status=() paths=()
while IFS= read -r -d '' state && IFS= read -r -d '' path; do
    status+=("$state") paths+=("$path")
done <"$work/list"

# A link (120000) or a submodule (160000) can stand for files that nobody reads here.
git diff --raw --no-renames "$from" "$head" >"$work/raw"
links=$(awk '$2 ~ /^1[26]0000$/ { sub(/^[^\t]*\t/, ""); print }' "$work/raw")
[ -z "$links" ] || refuse "symbolic link or submodule: ${links//$'\n'/, }"

reference='^rattle/((core|rules/.+)/(specs|lemmas|tests)/|core/proofs/Guarantee\.antt$)'
if [ "$mode" = auto ]; then
    mode=impl
    for path in "${paths[@]}"; do
        if [[ $path =~ $reference ]]; then mode=promise; fi
    done
fi

common='^rattle/(README\.md|core/(mutations\.tsv|src/respond\.rt|proofs/(Events|Invariants|Lib)\.antt)|rules/[0-9]{2}-[^/]+/(.+/)?(src/[^/]+\.rt|proofs/[^/]+\.antt))$'
promised='^rattle/(core/(BUILD\.bazel|specs/.+|tests/.+|proofs/Guarantee\.antt)|rules/[0-9]{2}-[^/]+/(.+/)?(BUILD\.bazel|specs/.+|lemmas/.+|tests/.+))$'
judged='^(rattle/rules/.+/src/lib\.rt|rattle/(core|rules/.+)/proofs/(.+/)?Impls\.antt|console/rattle-(transport|worker)\.ts|console/rattle.*\.test\.ts|package\.json|scripts/check-pr\.test\.ts)$'
declare -A ruled=() tested=()
for at in "${!paths[@]}"; do
    path=${paths[at]}
    # `export-ignore` would leave a file out of the archive judged below.
    if [[ $path =~ (^|/)\.gitattributes$ ]]; then refuse "neither mode changes $path"; fi
    # No mode deletes a reference vector or mutation.
    if [[ ${status[at]} == D && $path =~ ^rattle/.*tests/ ]]; then refuse "test de referință șters: $path"; fi
    if [ "$mode" = promise ]; then
        [[ $path =~ $common || $path =~ $promised ]] || refuse "un PR de logică nu schimbă $path"
        if [[ $path =~ ^rattle/(rules/[^/]+|core)/ ]]; then
            domain=${BASH_REMATCH[1]}
            case $path in
            */tests/*) tested[$domain]=1 ;;
            */specs/* | */lemmas/* | */src/* | */BUILD.bazel | */Guarantee.antt) ruled[$domain]=1 ;;
            esac
        fi
    else
        [[ ! $path =~ $judged && ($path =~ $common || ! $path =~ ^(rattle|\.github)/) ]] || refuse "un PR de implementare nu schimbă $path"
    fi
done

if [ "$mode" = promise ]; then
    for domain in "${!ruled[@]}"; do [ -n "${tested[$domain]:-}" ] || refuse "logică schimbată fără teste în $domain"; done
    for domain in "${!tested[@]}"; do [ -n "${ruled[$domain]:-}" ] || refuse "teste de referință schimbate fără logică în $domain"; done
    # These fields of a file of vectors, each combination once, in one spelling. A failure of jq is a failure here.
    fields() { git show "$1:$2" | jq -cS "$3" | LC_ALL=C sort -u; }
    question='[.rule, .input]' answer='[.rule, .input, .expected]'
    # A vector may get another answer together with its rule, but none is lost.
    for path in "${paths[@]}"; do
        [[ $path == */vectors.jsonl ]] || continue
        old=$(git show "$from:$path" 2>/dev/null | wc -l) || old=0
        new=$(git show "$head:$path" | wc -l)
        [ "$new" -ge "$old" ] || refuse "$path a scăzut de la $old la $new vectori"
        fields "$head" "$path" "$question" >"$work/after" || refuse "$path is not one JSON object per line"
        if git cat-file -e "$from:$path" 2>/dev/null; then
            fields "$from" "$path" "$question" >"$work/before" || refuse "$path cannot be read at the base"
            LC_ALL=C comm -23 "$work/before" "$work/after" >"$work/lost"
            [ ! -s "$work/lost" ] || refuse "$path lost $(wc -l <"$work/lost") questions (rule, input), the first $(head -c 200 "$work/lost" | head -n 1)"
            fields "$from" "$path" "$answer" >"$work/before"
        else
            : >"$work/before"
        fi
        # Not refused, only shown: the PR has to explain each of them.
        fields "$head" "$path" "$answer" >"$work/after"
        LC_ALL=C comm -13 "$work/before" "$work/after" >"$work/updated"
        [ ! -s "$work/updated" ] || { echo "check-pr: $path has $(wc -l <"$work/updated") new or changed answers, as [rule, input, expected]:"; cat "$work/updated"; }
    done
fi

# All of the commit, not only rattle/: the linter also reads the TypeScript around it.
mkdir "$work/tree"
git archive "$head" | tar -x -C "$work/tree"
options=(--skip-registry)
[ "$mode" = promise ] || options+=("--base=$from" "--head=$head")
repository=$(git rev-parse --absolute-git-dir)
(cd "$work/tree/rattle" && GIT_DIR=$repository node "$tools/lint.ts" "${options[@]}")
echo "check-pr: acceptat, mod $mode, ${#paths[@]} fișiere"
