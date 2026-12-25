#!/bin/bash
# Un PR schimbă ori regula (rattle/rules și rattle/tests, împreună), ori integrarea (restul), nu amândouă.
# Excepție: o reparație doar în proofs/ sau lemmas/ ale unei reguli nu cere teste noi.
# Se rulează versiunea din ramura de bază, pe care PR-ul nu o poate schimba:
#   git show main:rattle/check-pr.sh | bash -s main
set -euo pipefail
base=${1:?Folosire: check-pr.sh <ramura de bază>}
cd "$(git rev-parse --show-toplevel)"
from=$(git merge-base "$base" HEAD)

rules=0 tests=0 other=0 beyond_proofs=0
# --no-renames: o redenumire apare ca ștergere și adăugare, deci ambele căi sunt verificate.
while IFS= read -r -d '' path; do
    case $path in
    rattle/rules/*)
        rules=$((rules + 1))
        case $path in
        rattle/rules/*/proofs/*.antt | rattle/rules/*/lemmas/*.antt) ;;
        *) beyond_proofs=$((beyond_proofs + 1)) ;;
        esac
        ;;
    rattle/tests/*) tests=$((tests + 1)) ;;
    *) other=$((other + 1)) ;;
    esac
done < <(git diff -z --name-only --no-renames "$from" HEAD)

refuse() { echo "check-pr: respins, $*" >&2; exit 1; }
if [ $((rules + tests)) -eq 0 ]; then
    echo "check-pr: integrare, $other fișiere"
elif [ "$other" -ne 0 ]; then
    refuse "regula ($rules) și testele ei ($tests) sunt amestecate cu alte $other fișiere"
elif [ "$rules" -eq 0 ]; then
    refuse "teste de referință schimbate fără regulă"
elif [ "$tests" -ne 0 ]; then
    echo "check-pr: regulă, $rules fișiere, cu $tests teste"
elif [ "$beyond_proofs" -eq 0 ]; then
    echo "check-pr: reparație de demonstrație, $rules fișiere"
else
    refuse "regulă schimbată fără teste de referință"
fi
