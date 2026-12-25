#!/usr/bin/env bash
# Granița dintre un PR de logică și unul de implementare. Se rulează din checkoutul ramurii de bază, cu directorul curent
# în depozitul verificat: PR-ul nu își poate schimba judecătorul.
#   promise  schimbă reguli: specs/, lemmas/, src/ și proofs/, cu teste în exact aceleași domenii, și nimic din consolă
#   impl     schimbă consola sau corpul funcțiilor: semnăturile, contractele și testele de referință rămân, la fel src/lib.rt
#            din rules/ și testele din consolă care compară binarul cu vectorii
#   auto     promise dacă PR-ul atinge specs/, lemmas/ sau tests/ din rattle/, altfel impl
# Uneltele, .bazelrc, core/src/main.rt și workflow-ul nu trec în niciun mod: le integrează maintainer-ul, de mână.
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
from=$(git merge-base "$base" "$head") || refuse "fără strămoș comun cu $base"

# --no-renames: o redenumire apare ca ștergere și adăugare, deci ambele căi sunt verificate.
list=$(mktemp)
trap 'rm -f "$list"' EXIT
git diff -z --no-renames --name-status "$from" "$head" >"$list"
status=() paths=()
while IFS= read -r -d '' state && IFS= read -r -d '' path; do
    status+=("$state") paths+=("$path")
done <"$list"

reference='^rattle/((core|rules/.+)/(specs|lemmas|tests)/|core/proofs/Guarantee\.antt$)'
if [ "$mode" = auto ]; then
    mode=impl
    for path in "${paths[@]}"; do
        if [[ $path =~ $reference ]]; then mode=promise; fi
    done
fi

common='^rattle/(README\.md|core/(manifest\.sha256|mutations\.tsv|src/respond\.rt|proofs/(Events|Invariants|Lib)\.antt)|rules/[0-9]{2}-[^/]+/(.+/)?(src/[^/]+\.rt|proofs/[^/]+\.antt))$'
promised='^rattle/(core/(BUILD\.bazel|specs/.+|tests/.+|proofs/Guarantee\.antt)|rules/[0-9]{2}-[^/]+/(.+/)?(BUILD\.bazel|specs/.+|lemmas/.+|tests/.+))$'
judged='^(rattle/rules/.+/src/lib\.rt|console/rattle(-vectors)?\.test\.ts)$'
declare -A ruled=() tested=()
for at in "${!paths[@]}"; do
    path=${paths[at]}
    # Un vector sau o mutație de referință nu dispare în niciun mod.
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
    # Vectorii pot primi alt răspuns odată cu regula, dar nu se împuținează.
    for path in "${paths[@]}"; do
        [[ $path == */vectors.jsonl ]] || continue
        old=$(git show "$from:$path" 2>/dev/null | wc -l) || old=0
        new=$(git show "$head:$path" | wc -l)
        [ "$new" -ge "$old" ] || refuse "$path a scăzut de la $old la $new vectori"
    done
    (cd rattle && node "$tools/lint.ts" --skip-registry)
else
    (cd rattle && node "$tools/lint.ts" --skip-registry --base="$from" --head="$head")
fi
echo "check-pr: acceptat, mod $mode, ${#paths[@]} fișiere"
